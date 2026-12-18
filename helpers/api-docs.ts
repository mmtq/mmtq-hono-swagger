import type { Context } from 'hono';
import { docsEnabled, noteDisabledByDefault } from './docs-switch.js';

export interface ApiDocsOptions {
  /** Path of the generated `openapi.json`, read on the first request (Node, Bun, Deno). Use `spec` on edge runtimes. */
  file?: string;
  /** The OpenAPI document itself (or a function returning it), e.g. `import spec from './docs/openapi.json'`. */
  spec?: object | string | (() => object | string | Promise<object | string>);
  /**
   * Serve the document. Default: `false` when `NODE_ENV` is `production`, otherwise `true`.
   * When off, the route answers like one that does not exist (your `app.notFound` handler runs) and
   * the file is never read.
   */
  enabled?: boolean;
}

/**
 * Hono handler that serves the OpenAPI document (the `api-docs` switch).
 *
 * @example
 * app.get('/docs/openapi.json', apiDocs({ file: './docs/openapi.json' }))
 * app.get('/docs/openapi.json', apiDocs({ spec: openapi, enabled: process.env.EXPOSE_DOCS === 'true' }))
 */
export const apiDocs = (options: ApiDocsOptions) => {
  if (!options.file && !options.spec) throw new Error('apiDocs: pass `file` or `spec`.');
  noteDisabledByDefault('The OpenAPI document', options.enabled);
  let cached: string | undefined;

  const load = async (): Promise<string> => {
    if (cached !== undefined) return cached;
    let value: object | string;
    if (options.spec !== undefined) {
      value = typeof options.spec === 'function' ? await options.spec() : options.spec;
    } else {
      const fs = await import('node:fs/promises');
      value = await fs.readFile(options.file!, 'utf-8');
    }
    return (cached = typeof value === 'string' ? value : JSON.stringify(value));
  };

  return async (c: Context) => {
    if (!docsEnabled(options.enabled)) return c.notFound();
    return c.body(await load(), 200, { 'content-type': 'application/json; charset=UTF-8' });
  };
};
