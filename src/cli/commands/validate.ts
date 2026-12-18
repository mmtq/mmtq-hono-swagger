import { loadConfig } from '../../config/loader';
import { scanWithConfig } from '../../core/pipeline';
import { printDiagnostics, printUnresolved, unresolvedPercent } from '../report';
import type { GlobalOptions } from '../report';

export interface ValidateCommandOptions extends GlobalOptions {
  ci?: boolean;
  verbose?: boolean;
}

export async function validateAction(options: ValidateCommandOptions = {}) {
  const config = await loadConfig(process.cwd(), options.config);
  const { scan, diagnostics } = scanWithConfig(config);

  console.log('Validation results:');
  console.log(`- Resolved:   ${scan.resolved.length}`);
  console.log(`- Unresolved: ${scan.unresolved.length}`);
  console.log(`- Warnings:   ${diagnostics.filter(d => d.level === 'warning').length}`);
  if (scan.resolved.length + scan.unresolved.length === 0) {
    console.warn('\nNo routes were found. Check `entry` (the file that serves your app) or `include` in your config.');
  }
  printUnresolved(scan);
  printDiagnostics(diagnostics, options.verbose);

  if (options.ci) {
    const percent = unresolvedPercent(scan);
    if (percent > config.unresolvedThreshold) {
      console.error(`\nCI check failed: unresolved routes (${percent.toFixed(2)}%) exceed threshold (${config.unresolvedThreshold}%).`);
      process.exitCode = 1;
    } else {
      console.log('\nCI check passed.');
    }
  }
}
