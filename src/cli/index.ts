#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import { generateAction } from './commands/generate';
import { watchAction } from './commands/watch';
import { validateAction } from './commands/validate';
import { serveAction } from './commands/serve';
import { cleanAction } from './commands/clean';

function readVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf-8'));
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const program = new Command();

program
  .name('hono-swagger')
  .description('Build-time OpenAPI generator for Hono + Zod')
  .version(readVersion())
  .option('-c, --config <path>', 'Path to the config file (default: openapi.config.{ts,js,mjs,cjs,json} in the current directory)');

const withGlobals = <T extends object>(action: (options: T) => Promise<void>) =>
  async (options: T) => action({ ...program.opts(), ...options });

program.command('generate')
  .description('Generate OpenAPI docs from source files')
  .option('--strict', 'Exit non-zero on warnings or when unresolved routes exceed unresolvedThreshold')
  .option('--verbose', 'Show informational notes')
  .action(withGlobals(generateAction));

program.command('watch')
  .description('Watch source files and regenerate docs on change')
  .option('--verbose', 'Show informational notes')
  .action(withGlobals(watchAction));

program.command('validate')
  .description('Check that routes resolve statically and the generated spec is consistent')
  .option('--ci', 'Exit non-zero if the unresolved percentage exceeds the threshold')
  .option('--verbose', 'Show informational notes')
  .action(withGlobals(validateAction));

program.command('serve')
  .description('Serve the generated static Swagger UI locally')
  .option('-p, --port <port>', 'Port to serve on', '8080')
  .option('--host <host>', 'Host to bind (use 0.0.0.0 to expose on the network)', '127.0.0.1')
  .action(withGlobals(serveAction));

program.command('clean')
  .description('Remove the output directory')
  .action(withGlobals(cleanAction));

program.parseAsync(process.argv).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Error: ${message}`);
  if (process.env.DEBUG && err instanceof Error && err.stack) console.error(err.stack);
  process.exit(1);
});
