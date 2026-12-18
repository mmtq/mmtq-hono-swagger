import * as fs from 'fs';
import * as path from 'path';
import type { OpenAPIV3 } from 'openapi-types';
import type { Project, SourceFile } from 'ts-morph';
import type { LoadedConfig } from '../config/loader';
import { loadConfig, resolveConfig } from '../config/loader';
import type { UserConfig } from '../config/schema';
import { createProject, detectZodMajor, globFallback } from './project';
import type { ProjectSetup } from './project';
import { extractRoutes } from '../adapters/hono/route-extractor';
import { assembleOpenAPI, lintDocument } from './openapi-assembler';
import type { Diagnostic, ValidationResult } from './ir';
import { writeJson } from './output/json-writer';
import { writeYaml } from './output/yaml-writer';
import { writeSwaggerUi } from './output/swagger-ui';

export interface ScanOutput {
  scan: ValidationResult;
  document: OpenAPIV3.Document;
  /** Scanner + lint + config diagnostics */
  diagnostics: Diagnostic[];
  /** Syntax errors in scanned files (also in `diagnostics`). Watch mode keeps the previous docs while there are any. */
  syntaxErrors: Diagnostic[];
}

/** Syntax errors in the scanned files: the parser recovers from them, so routes could be half-read. */
function findSyntaxErrors(project: Project, files: SourceFile[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  const program = project.getProgram();
  for (const file of files) {
    const first = program.getSyntacticDiagnostics(file)[0];
    if (!first) continue;
    const start = first.getStart();
    out.push({
      level: 'warning',
      message: `Syntax error: ${first.getMessageText().toString().split('\n')[0]}`,
      sourceFile: file.getFilePath(),
      sourceLine: start === undefined ? undefined : file.getLineAndColumnAtPos(start).line
    });
  }
  return out;
}

/** Scans the project files and assembles the OpenAPI document (no file output). */
export function buildFromProject(
  config: LoadedConfig,
  project: Project,
  files: SourceFile[],
  extraWarnings: string[] = [],
  entryFiles?: SourceFile[]
): ScanOutput {
  const scan = extractRoutes(project, {
    files,
    entryFiles,
    securityMiddleware: config.securityMiddleware,
    autoDetectAuth: config.autoDetectAuth,
    securitySchemes: config.securitySchemes,
    validators: config.validators,
    inferResponses: config.inferResponses
  });

  const document = assembleOpenAPI(scan.resolved, {
    info: config.info as OpenAPIV3.InfoObject,
    servers: config.servers,
    securitySchemes: config.securitySchemes,
    security: config.security,
    tags: config.tags,
    externalDocs: config.externalDocs,
    validationErrorResponse: config.validationErrorResponse,
    documentUnauthorized: config.documentUnauthorized,
    zodMajor: detectZodMajor(config.rootDir)
  }, {
    components: scan.components,
    detectedSecuritySchemes: scan.detectedSecuritySchemes
  });

  const syntaxErrors = findSyntaxErrors(project, files);
  const diagnostics: Diagnostic[] = [
    ...syntaxErrors,
    ...extraWarnings.map(message => ({ level: 'warning' as const, message })),
    ...(config.responseWrappers ? [{ level: 'info' as const, message: '`responseWrappers` is deprecated and ignored: schema factories such as paginated(Item) are resolved automatically.' }] : []),
    ...(scan.diagnostics ?? []),
    ...specDiagnostics(config),
    ...scan.flagged.map(f => ({ level: 'warning' as const, message: f.reason, sourceFile: f.route.sourceFile, sourceLine: f.route.sourceLine })),
    ...lintDocument(document)
  ];
  return { scan, document, diagnostics, syntaxErrors };
}

/** Creates the project from the config and builds the document. */
export function scanWithConfig(config: LoadedConfig): ScanOutput & { project: Project; setup: ProjectSetup } {
  const setup = setupProject(config);
  return { ...scanSetup(config, setup), project: setup.project, setup };
}

/** Creates the project for a config: entry mode by default, glob mode when `include` is set. */
export function setupProject(config: LoadedConfig): ProjectSetup {
  return createProject({
    rootDir: config.rootDir,
    entry: config.entry,
    include: config.include,
    exclude: config.exclude,
    tsconfig: config.tsconfig
  });
}

/**
 * Scans a project setup. When the entry was only guessed and serves no Hono app (e.g. `src/index.ts` is a
 * barrel), falls back to scanning `src/**\/*.ts` and says so. `setup` is updated in place for watch mode.
 */
export function scanSetup(config: LoadedConfig, setup: ProjectSetup): ScanOutput {
  const { files, entryFiles } = setup.collect();
  const output = buildFromProject(config, setup.project, files, setup.warnings, entryFiles);
  if (setup.mode !== 'entry' || output.scan.servedApps) return withEntryNote(output, setup, entryFiles);

  const entries = (entryFiles ?? []).map(f => path.relative(config.rootDir, f.getFilePath())).join(', ');
  if (setup.entryAutoDetected) {
    Object.assign(setup, globFallback(setup, config.rootDir, config.exclude));
    const fallback = buildFromProject(config, setup.project, setup.files, setup.warnings);
    fallback.diagnostics.unshift({
      level: 'warning',
      message: `No Hono app is served from ${entries} (found by convention), so all files under src/ were scanned instead. Set \`entry\` in the config to the file that serves your app.`
    });
    return fallback;
  }
  output.diagnostics.unshift({
    level: 'warning',
    message: `No Hono app is served from the entry (${entries}). Expected e.g. \`export default app\`, \`serve({ fetch: app.fetch })\` or \`export const app = new Hono()\`.`
  });
  return output;
}

function withEntryNote(output: ScanOutput, setup: ProjectSetup, entryFiles?: SourceFile[]): ScanOutput {
  if (setup.mode === 'entry' && setup.entryAutoDetected && entryFiles?.length) {
    output.diagnostics.unshift({
      level: 'info',
      message: `Entry detected by convention: ${entryFiles.map(f => path.relative(process.cwd(), f.getFilePath())).join(', ')}`
    });
  }
  return output;
}

const RESERVED_OUTPUT_NAMES = new Set(['openapi.json', 'swagger.yaml', 'index.html']);

/** `swaggerUi: false` / `{ enabled: false }`, or no documents at all (`apiDocs.enabled: false`), means no page. */
function uiEnabled(config: LoadedConfig): boolean {
  if (config.apiDocs.enabled === false) return false;
  return typeof config.swaggerUi === 'object' ? config.swaggerUi.enabled !== false : Boolean(config.swaggerUi);
}

/** Local spec files listed in `swaggerUi.specs` (shown in the selector, copied next to the generated docs). */
export function extraSpecFiles(config: LoadedConfig): { name: string; from: string; file: string }[] {
  const specs = uiEnabled(config) && typeof config.swaggerUi === 'object' ? config.swaggerUi.specs ?? [] : [];
  return specs
    .filter(spec => spec.file)
    .map(spec => ({ name: spec.name, from: path.resolve(config.rootDir, spec.file!), file: path.basename(spec.file!) }));
}

function usableSpecFile(config: LoadedConfig, file: string): boolean {
  return !RESERVED_OUTPUT_NAMES.has(path.basename(file)) && fs.existsSync(path.resolve(config.rootDir, file));
}

/** Problems with `swaggerUi.specs`: reported as warnings, they never stop the build. */
function specDiagnostics(config: LoadedConfig): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const spec of extraSpecFiles(config)) {
    const shown = path.relative(process.cwd(), spec.from) || spec.from;
    if (RESERVED_OUTPUT_NAMES.has(spec.file)) {
      out.push({ level: 'warning', message: `swaggerUi.specs "${spec.name}": ${shown} would overwrite a generated file; rename it (not ${[...RESERVED_OUTPUT_NAMES].join(', ')}).` });
    } else if (!fs.existsSync(spec.from)) {
      out.push({ level: 'warning', message: `swaggerUi.specs "${spec.name}": ${shown} was not found, so it is left out of the selector. For better-auth, save it with \`hono-swagger auth-schema <url>\`.` });
    }
  }
  return out;
}

/** Writes the configured output formats. Returns the written file paths. */
export function writeOutputs(document: OpenAPIV3.Document, config: LoadedConfig): string[] {
  const outputDir = path.resolve(config.rootDir, config.outputDir);
  const written: string[] = [];
  if (config.apiDocs.enabled === false) return written;
  if (config.formats.includes('json')) written.push(writeJson(document, outputDir));
  if (config.formats.includes('yaml')) written.push(writeYaml(document, outputDir));
  if (uiEnabled(config)) {
    const specUrl = config.formats.includes('json') ? 'openapi.json' : 'swagger.yaml';
    const { specs, primaryName, enabled: _enabled, ...page } = typeof config.swaggerUi === 'object' ? config.swaggerUi : ({} as { specs?: undefined; primaryName?: undefined; enabled?: undefined });
    for (const spec of extraSpecFiles(config)) {
      const dest = path.join(outputDir, spec.file);
      if (RESERVED_OUTPUT_NAMES.has(spec.file) || !fs.existsSync(spec.from) || path.resolve(spec.from) === path.resolve(dest)) continue;
      fs.mkdirSync(outputDir, { recursive: true });
      fs.copyFileSync(spec.from, dest);
      written.push(dest);
    }
    // A definition selector: yours first, then the extra specs
    const mine = primaryName ?? config.info.title;
    // A `file` spec that is missing (or would overwrite a generated file) is dropped: it would 404 in the selector
    const usable = (specs ?? []).filter(s => s.url || usableSpecFile(config, s.file!));
    const urls = usable.length
      ? [{ name: mine, url: specUrl }, ...usable.map(s => ({ name: s.name, url: s.url ?? path.basename(s.file!) }))]
      : undefined;
    written.push(writeSwaggerUi(outputDir, specUrl, { title: config.info.title, ...page, urls, primaryName: urls ? mine : undefined }));
  }
  return written;
}

export interface GenerateOptions {
  /** Directory to look for the config in (default process.cwd()) */
  cwd?: string;
  /** Explicit config file path */
  configPath?: string;
  /** Inline config instead of a config file (paths resolve against `cwd`) */
  config?: UserConfig;
  /** Write files to outputDir (default true) */
  write?: boolean;
}

export interface GenerateResult extends ScanOutput {
  config: LoadedConfig;
  files: string[];
}

/**
 * Programmatic API: generate the OpenAPI document.
 *
 * @example
 * import { generate } from 'hono-swagger';
 * const { document } = await generate({ write: false });
 */
export async function generate(options: GenerateOptions = {}): Promise<GenerateResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const config = options.config ? resolveConfig(options.config, cwd) : await loadConfig(cwd, options.configPath);
  const output = scanWithConfig(config);
  const files = options.write === false ? [] : writeOutputs(output.document, config);
  return { ...output, config, files };
}
