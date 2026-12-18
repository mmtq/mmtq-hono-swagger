import * as path from 'path';
import { Project } from 'ts-morph';
import { extractRoutes } from '../src/adapters/hono/route-extractor';
import type { ExtractOptions } from '../src/adapters/hono/route-extractor';
import { assembleOpenAPI, lintDocument } from '../src/core/openapi-assembler';
import type { AssembleConfig } from '../src/core/openapi-assembler';
import { DEFAULT_COMPILER_OPTIONS, collectEntryGraph } from '../src/core/project';

let counter = 0;

/**
 * Builds an in-memory project whose files live inside the repo (so `hono`, `zod` and
 * `@hono/zod-validator` resolve from node_modules) and runs the full pipeline.
 */
export function scan(
  files: Record<string, string>,
  options: ExtractOptions & { assemble?: Partial<AssembleConfig>; resolveTypes?: boolean; entry?: string | string[] } = {}
) {
  const root = path.join(__dirname, '.virtual', `case${counter++}`);
  const project = options.resolveTypes === false
    ? new Project({ useInMemoryFileSystem: true, compilerOptions: DEFAULT_COMPILER_OPTIONS })
    : new Project({ compilerOptions: DEFAULT_COMPILER_OPTIONS });
  const sourceFiles = Object.entries(files).map(([name, text]) =>
    project.createSourceFile(options.resolveTypes === false ? `/${name}` : path.join(root, name), text)
  );
  let scanOptions: ExtractOptions = { files: sourceFiles, ...options };
  let scanned = sourceFiles;
  if (options.entry) {
    // Entry mode: only files reachable from the entry are scanned, like the CLI does
    const entries = (Array.isArray(options.entry) ? options.entry : [options.entry]).map(e => path.join(root, e));
    const graph = collectEntryGraph(project, entries);
    scanned = graph.files;
    scanOptions = { ...options, files: graph.files, entryFiles: graph.entryFiles };
  }
  const result = extractRoutes(project, scanOptions);
  const doc = assembleOpenAPI(
    result.resolved,
    { info: { title: 'Test', version: '1.0.0' }, ...(options.assemble ?? {}) },
    { components: result.components, detectedSecuritySchemes: result.detectedSecuritySchemes }
  );
  const relative = (f: { getFilePath(): string }) => path.relative(root, f.getFilePath()).split(path.sep).join('/');
  return { result, doc, lint: lintDocument(doc), scannedFiles: scanned.map(relative).sort() };
}

export function operations(doc: any): string[] {
  return Object.entries(doc.paths).flatMap(([p, item]: [string, any]) => Object.keys(item).map(m => `${m.toUpperCase()} ${p}`)).sort();
}

export const HEADER = `
import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
`;
