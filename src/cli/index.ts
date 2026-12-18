#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import { generateAction } from './commands/generate';
import { watchAction } from './commands/watch';
import { validateAction } from './commands/validate';
import { serveAction } from './commands/serve';
import { cleanAction } from './commands/clean';
import { authSchemaAction } from './commands/authSchema';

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

program.command('auth-schema <url>')
  .alias('fetch-schema')
  .description("Save an OpenAPI document from a running server (e.g. better-auth's /api/auth/open-api/generate-schema) so it can be listed in `swaggerUi.specs`")
  .option('-o, --out <file>', 'File to write', 'auth.openapi.json')
  .option('-H, --header <header...>', 'Request header, e.g. "Cookie: better-auth.session_token=..." (repeatable)')
  .option('--timeout <ms>', 'Give up after this many milliseconds', '10000')
  .action((url: string, options: object) => authSchemaAction(url, { ...program.opts(), ...options }));

program.parseAsync(process.argv).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Error: ${message}`);
  if (process.env.DEBUG && err instanceof Error && err.stack) console.error(err.stack);
  process.exit(1);
});
