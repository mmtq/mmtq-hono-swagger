import * as fs from 'fs';
import * as path from 'path';
import { Node, Project, ts } from 'ts-morph';
import type { SourceFile } from 'ts-morph';

/**
 * How the files to scan are chosen.
 * - `entry`: start at the app's entry file(s) and follow imports, like the runtime does. Only code that is
 *   actually loaded by the server is scanned, and only apps served from the entry are documented.
 * - `include`: scan every file matching the glob patterns (needed for file-based routing, e.g. HonoX).
 */
export type ScanMode = 'entry' | 'include';

export interface ProjectSetup {
  project: Project;
  mode: ScanMode;
  /** The files scanned for routes. */
  files: SourceFile[];
  /** Entry mode: the entry files (the apps they serve are the documented roots). */
  entryFiles?: SourceFile[];
  /** Entry mode: whether the entry was found by convention rather than configured. */
  entryAutoDetected?: boolean;
  tsconfigPath?: string;
  warnings: string[];
  /** Re-collects the files to scan after source changes (watch mode). */
  collect(): { files: SourceFile[]; entryFiles?: SourceFile[] };
}

export interface ProjectOptions {
  rootDir: string;
  /** Entry file(s) of the app. When omitted (and `include` too) it is detected by convention. */
  entry?: string | string[];
  /** Glob patterns of files to scan instead of following imports from an entry. */
  include?: string[];
  exclude?: string[];
  tsconfig?: string;
}

export const DEFAULT_COMPILER_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowJs: true,
  strict: true,
  esModuleInterop: true,
  skipLibCheck: true,
  resolveJsonModule: true,
  jsx: ts.JsxEmit.Preserve
};

export const DEFAULT_INCLUDE = ['src/**/*.ts'];

const ENTRY_NAMES = ['index', 'app', 'server', 'main'];
const ENTRY_EXTENSIONS = ['.ts', '.mts', '.tsx', '.js', '.mjs'];
const CODE_FILE = /\.(c|m)?(t|j)sx?$/;

/**
 * Creates the ts-morph project used for analysis. The user's tsconfig.json is used when available so that
 * path aliases (`@/schemas`), module resolution and library types (hono, zod, prisma, ...) resolve correctly.
 */
export function createProject(options: ProjectOptions): ProjectSetup {
  const warnings: string[] = [];
  const rootDir = path.resolve(options.rootDir);
  const project = loadProject(rootDir, options.tsconfig, warnings);
  const tsconfigPath = project.getCompilerOptions().configFilePath as string | undefined;
  const exclude = options.exclude ?? [];

  // 1. explicit entry, 2. explicit include, 3. entry by convention, 4. default include
  let entryPaths: string[] = [];
  let entryAutoDetected = false;
  if (options.entry !== undefined) {
    const configured = (Array.isArray(options.entry) ? options.entry : [options.entry]).map(e => path.resolve(rootDir, e));
    entryPaths = configured.filter(p => fs.existsSync(p));
    for (const missing of configured.filter(p => !fs.existsSync(p))) warnings.push(`Entry file not found: ${missing}`);
    if (options.include) warnings.push('`include` is ignored because `entry` is set');
  } else if (!options.include) {
    entryPaths = detectEntries(rootDir);
    entryAutoDetected = entryPaths.length > 0;
  }

  if (entryPaths.length) {
    const excluded = excludedPaths(project, rootDir, exclude);
    const collect = () => collectEntryGraph(project, entryPaths, excluded);
    const first = collect();
    return { project, mode: 'entry', ...first, entryAutoDetected, tsconfigPath, warnings, collect };
  }

  const include = options.include ?? DEFAULT_INCLUDE;
  if (options.entry !== undefined) warnings.push(`No entry file found; scanning ${include.join(', ')} instead`);
  const files = addGlobFiles(project, rootDir, include, exclude);
  if (files.length === 0) {
    warnings.push(
      options.include
        ? `No source files matched include patterns (${include.join(', ')}) relative to ${rootDir}`
        : `No entry file found (looked for src/{${ENTRY_NAMES.join(',')}}.ts and the same names in ${rootDir}) and no files match ${include.join(', ')}. Set \`entry\` in the config.`
    );
  }
  const collect = () => ({ files: addGlobFiles(project, rootDir, include, exclude) });
  return { project, mode: 'include', files, tsconfigPath, warnings, collect };
}

/** Same project, scanning files by glob instead (fallback when an auto-detected entry serves no app). */
export function globFallback(setup: ProjectSetup, rootDir: string, exclude: string[] = []): ProjectSetup {
  const files = addGlobFiles(setup.project, path.resolve(rootDir), DEFAULT_INCLUDE, exclude);
  const collect = () => ({ files: addGlobFiles(setup.project, path.resolve(rootDir), DEFAULT_INCLUDE, exclude) });
  return { ...setup, mode: 'include', files, entryFiles: undefined, entryAutoDetected: undefined, collect };
}

function loadProject(rootDir: string, tsconfig: string | undefined, warnings: string[]): Project {
  const tsconfigPath = tsconfig
    ? path.resolve(rootDir, tsconfig)
    : fs.existsSync(path.join(rootDir, 'tsconfig.json')) ? path.join(rootDir, 'tsconfig.json') : undefined;
  if (tsconfigPath) {
    if (!fs.existsSync(tsconfigPath)) {
      warnings.push(`tsconfig not found at ${tsconfigPath}; using default compiler options`);
    } else {
      try {
        return new Project({ tsConfigFilePath: tsconfigPath, skipAddingFilesFromTsConfig: true });
      } catch (e: any) {
        warnings.push(`Could not load ${tsconfigPath} (${e?.message ?? e}); using default compiler options`);
      }
    }
  }
  return new Project({ compilerOptions: DEFAULT_COMPILER_OPTIONS });
}

/**
 * Conventional entry points: a TypeScript `module`/`main` in package.json, then src/{index,app,server,main},
 * then the same names in the project root. All matches in the first location found are used, so a
 * `src/index.ts` that serves the app from `src/app.ts` works either way.
 */
export function detectEntries(rootDir: string): string[] {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    const fromPkg = [pkg.module, pkg.main]
      .filter((p): p is string => typeof p === 'string' && /\.(m|c)?tsx?$/.test(p))
      .map(p => path.resolve(rootDir, p))
      .filter(p => fs.existsSync(p));
    if (fromPkg.length) return [fromPkg[0]];
  } catch {
    // no or invalid package.json
  }
  for (const dir of [path.join(rootDir, 'src'), rootDir]) {
    const found: string[] = [];
    for (const name of ENTRY_NAMES) {
      const ext = ENTRY_EXTENSIONS.find(e => fs.existsSync(path.join(dir, name + e)));
      if (ext) found.push(path.join(dir, name + ext));
    }
    if (found.length) return found;
  }
  return [];
}

function toGlob(rootDir: string, pattern: string): string {
  const raw = pattern.startsWith('!') ? pattern.slice(1) : pattern;
  const absolute = path.isAbsolute(raw) ? raw : path.join(rootDir, raw);
  return absolute.split(path.sep).join('/');
}

function addGlobFiles(project: Project, rootDir: string, include: string[], exclude: string[]): SourceFile[] {
  return project.addSourceFilesAtPaths([
    ...include.map(p => toGlob(rootDir, p)),
    ...exclude.map(p => `!${toGlob(rootDir, p)}`),
    '!**/node_modules/**',
    '!**/*.d.ts'
  ]);
}

function excludedPaths(project: Project, rootDir: string, exclude: string[]): Set<string> {
  if (!exclude.length) return new Set();
  return new Set(project.getFileSystem().globSync(exclude.map(p => toGlob(rootDir, p))).map(normalize));
}

function normalize(file: string): string {
  return path.resolve(file).split(path.sep).join('/').toLowerCase();
}

/**
 * Follows imports from the entry files the way the runtime loads modules: static imports (also side-effect
 * `import './routes'`), re-exports, `import('...')` and `require('...')` with literal specifiers.
 * Type-only imports are skipped; so are packages in node_modules and declaration files.
 */
export function collectEntryGraph(
  project: Project,
  entryPaths: string[],
  excluded: Set<string> = new Set()
): { files: SourceFile[]; entryFiles: SourceFile[] } {
  const options = project.getCompilerOptions();
  const host = project.getModuleResolutionHost();
  const seen = new Map<string, SourceFile>();
  const entryFiles: SourceFile[] = [];
  const queue: SourceFile[] = [];

  const visit = (filePath: string, isEntry = false) => {
    const key = normalize(filePath);
    if (seen.has(key) || (excluded.has(key) && !isEntry)) return;
    const file = project.getSourceFile(filePath) ?? project.addSourceFileAtPathIfExists(filePath);
    if (!file || file.isDeclarationFile()) return;
    seen.set(key, file);
    if (isEntry) entryFiles.push(file);
    queue.push(file);
  };

  for (const entry of entryPaths) visit(entry, true);
  while (queue.length) {
    const file = queue.shift()!;
    for (const specifier of runtimeImports(file)) {
      let resolved: ts.ResolvedModuleFull | undefined;
      try {
        resolved = ts.resolveModuleName(specifier, file.getFilePath(), options, host).resolvedModule;
      } catch {
        resolved = undefined;
      }
      if (!resolved || resolved.isExternalLibraryImport) continue;
      const target = resolved.resolvedFileName;
      if (target.includes('/node_modules/') || target.endsWith('.d.ts') || !CODE_FILE.test(target)) continue;
      visit(target);
    }
  }
  return { files: [...seen.values()], entryFiles };
}

function runtimeImports(file: SourceFile): string[] {
  const out: string[] = [];
  for (const decl of file.getImportDeclarations()) {
    if (decl.isTypeOnly()) continue;
    const clause = decl.getImportClause();
    // `import { type A, type B } from './x'` is erased too
    const named = clause?.getNamedImports() ?? [];
    if (clause && !clause.getDefaultImport() && !clause.getNamespaceImport() && named.length && named.every(n => n.isTypeOnly())) continue;
    out.push(decl.getModuleSpecifierValue());
  }
  for (const decl of file.getExportDeclarations()) {
    const specifier = decl.getModuleSpecifierValue();
    if (specifier && !decl.isTypeOnly()) out.push(specifier);
  }
  file.forEachDescendant(node => {
    if (!Node.isCallExpression(node)) return;
    const callee = node.getExpression();
    const isDynamicImport = callee.getKind() === ts.SyntaxKind.ImportKeyword;
    const isRequire = Node.isIdentifier(callee) && callee.getText() === 'require';
    if (!isDynamicImport && !isRequire) return;
    const arg = node.getArguments()[0];
    if (arg && (Node.isStringLiteral(arg) || Node.isNoSubstitutionTemplateLiteral(arg))) out.push(arg.getLiteralValue());
  });
  return out;
}

/** Major version of the `zod` the project uses (looked up from `rootDir` upwards), or undefined when it is not installed. */
export function detectZodMajor(rootDir: string): number | undefined {
  let dir = path.resolve(rootDir);
  for (;;) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', 'zod', 'package.json'), 'utf8'));
      const major = parseInt(String(pkg.version).split('.')[0], 10);
      return Number.isFinite(major) ? major : undefined;
    } catch {
      /* not here */
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
