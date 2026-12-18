import * as fs from 'fs';
import * as path from 'path';
import { fetchOpenApiSchema } from '../../core/fetch-schema';
import type { GlobalOptions } from '../report';

export interface AuthSchemaOptions extends GlobalOptions {
  out?: string;
  header?: string[];
  timeout?: string;
}

export async function authSchemaAction(url: string, options: AuthSchemaOptions = {}) {
  const headers: Record<string, string> = {};
  for (const h of options.header ?? []) {
    const i = h.indexOf(':');
    if (i < 1) throw new Error(`Invalid --header "${h}". Use "Name: value".`);
    headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
  }
  const timeoutMs = options.timeout ? Number(options.timeout) : undefined;
  if (timeoutMs !== undefined && !(timeoutMs > 0)) throw new Error(`Invalid --timeout "${options.timeout}".`);

  console.log(`Fetching ${url} ...`);
  const doc = await fetchOpenApiSchema({ url, headers, timeoutMs });

  const out = path.resolve(process.cwd(), options.out ?? 'auth.openapi.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(doc, null, 2) + '\n', 'utf-8');

  const operations = Object.values<any>(doc.paths).reduce((n, item) => n + Object.keys(item ?? {}).filter(k => !k.startsWith('x-') && k !== 'parameters').length, 0);
  const rel = path.relative(process.cwd(), out).split(path.sep).join('/') || out;
  console.log(`Saved ${Object.keys(doc.paths).length} path(s), ${operations} operation(s) to ${rel}.`);
  console.log(`\nNext, show it next to your API in openapi.config.ts and commit the file:\n\n  swaggerUi: { specs: [{ name: 'Better Auth', file: '${rel}' }] },\n`);
  console.log('Re-run this command whenever you add or remove an auth plugin.');
}
