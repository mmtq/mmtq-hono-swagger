import type { Project } from 'ts-morph';
import { extractRoutes } from './adapters/hono/route-extractor';
import type { ExtractOptions } from './adapters/hono/route-extractor';
import type { ValidationResult } from './core/ir';

export function runScanner(project: Project, options: ExtractOptions = {}): ValidationResult {
  return extractRoutes(project, options);
}
