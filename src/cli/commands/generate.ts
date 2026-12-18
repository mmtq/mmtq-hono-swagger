import * as path from 'path';
import { loadConfig } from '../../config/loader';
import { scanWithConfig, writeOutputs } from '../../core/pipeline';
import { printDiagnostics, printUnresolved, unresolvedPercent } from '../report';
import type { GlobalOptions } from '../report';

export interface GenerateCommandOptions extends GlobalOptions {
  strict?: boolean;
  verbose?: boolean;
}

export async function generateAction(options: GenerateCommandOptions = {}) {
  const config = await loadConfig(process.cwd(), options.config);

  console.log('Scanning Hono routes...');
  const { scan, document, diagnostics } = scanWithConfig(config);

  const operations = Object.values(document.paths).reduce((n, item) => n + Object.keys(item ?? {}).length, 0);
  console.log(
    `Found ${scan.resolved.length} route(s) -> ${operations} operation(s), ${Object.keys(document.components?.schemas ?? {}).length} schema(s)` +
      (scan.droppedOperations ? `; ${scan.droppedOperations} operation(s) left out (see warnings).` : '.')
  );
  printUnresolved(scan);
  printDiagnostics(diagnostics, options.verbose);

  const files = writeOutputs(document, config);
  console.log(files.length
    ? `\nWrote:\n${files.map(f => `  ${path.relative(process.cwd(), f) || f}`).join('\n')}`
    : '\nNo files written: `apiDocs.enabled` is false in the config.');

  if (options.strict) {
    const percent = unresolvedPercent(scan);
    const warnings = diagnostics.filter(d => d.level === 'warning').length;
    if (percent > config.unresolvedThreshold || warnings > 0) {
      console.error(`\n--strict: failing (${percent.toFixed(1)}% unresolved, threshold ${config.unresolvedThreshold}%; ${warnings} warning(s)).`);
      process.exitCode = 1;
    }
  }
}
