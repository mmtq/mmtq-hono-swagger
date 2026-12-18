import * as path from 'path';
import type { Diagnostic, ValidationResult } from '../core/ir';

export interface GlobalOptions {
  config?: string;
}

function location(file?: string, line?: number): string {
  if (!file) return '';
  const rel = path.relative(process.cwd(), file) || file;
  return ` (${rel}${line ? `:${line}` : ''})`;
}

export function printUnresolved(scan: ValidationResult): void {
  if (!scan.unresolved.length) return;
  console.warn(`\n${scan.unresolved.length} route(s) could not be resolved statically:`);
  for (const r of scan.unresolved) {
    console.warn(`  [${r.method.toUpperCase()}] ${r.path} - ${r.reason}${location(r.sourceFile, r.sourceLine)}`);
  }
}

export function printDiagnostics(diagnostics: Diagnostic[], verbose = false): void {
  const warnings = diagnostics.filter(d => d.level === 'warning');
  const infos = diagnostics.filter(d => d.level === 'info');
  if (warnings.length) {
    console.warn(`\n${warnings.length} warning(s):`);
    for (const d of warnings) console.warn(`  ! ${d.message}${location(d.sourceFile, d.sourceLine)}`);
  }
  if (infos.length && verbose) {
    console.log(`\n${infos.length} note(s):`);
    for (const d of infos) console.log(`  - ${d.message}${location(d.sourceFile, d.sourceLine)}`);
  } else if (infos.length) {
    console.log(`\n${infos.length} note(s) hidden (use --verbose to show).`);
  }
}

export function unresolvedPercent(scan: ValidationResult): number {
  // One unresolved mount can hide many operations: count the larger of the two so the CI gate sees the real loss
  // Unmounted routers only hide operations when a .route() mount could not be resolved; otherwise they are unused code
  const failedMount = scan.unresolved.some(r => r.method === 'route');
  const missing = failedMount ? Math.max(scan.unresolved.length, scan.droppedOperations ?? 0) : scan.unresolved.length;
  const total = scan.resolved.length + missing;
  return total === 0 ? 0 : (missing / total) * 100;
}
