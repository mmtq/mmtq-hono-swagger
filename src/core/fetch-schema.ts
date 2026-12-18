export interface FetchSchemaOptions {
  url: string;
  /** Extra request headers, e.g. `{ Cookie: 'better-auth.session_token=...' }`. */
  headers?: Record<string, string>;
  /** Milliseconds before giving up. Default 10000. */
  timeoutMs?: number;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
}

export class FetchSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FetchSchemaError';
  }
}

/**
 * Downloads an OpenAPI document from a running server (e.g. better-auth's
 * `/api/auth/open-api/generate-schema`) and stamps it with where and when it came from.
 */
export async function fetchOpenApiSchema(options: FetchSchemaOptions): Promise<any> {
  const doFetch = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    new URL(options.url);
  } catch {
    throw new FetchSchemaError(`"${options.url}" is not a valid URL. Example: http://localhost:3000/api/auth/open-api/generate-schema`);
  }
  try {
    response = await doFetch(options.url, {
      headers: { accept: 'application/json', ...options.headers },
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000)
    });
  } catch (e: any) {
    const reason = e?.cause?.code ?? e?.name ?? e?.message;
    throw new FetchSchemaError(`Could not reach ${options.url} (${reason}). Is your server running?`);
  }

  if (response.status === 404) {
    throw new FetchSchemaError(
      `${options.url} returned 404. For better-auth, enable the plugin (\`import { openAPI } from 'better-auth/plugins'\`, then \`plugins: [openAPI()]\`) ` +
      'and check the base path of your auth routes.'
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new FetchSchemaError(`${options.url} returned ${response.status}. Pass credentials with --header, e.g. --header "Cookie: better-auth.session_token=..."`);
  }
  if (!response.ok) {
    const body = (await response.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
    const needsMigration = /migrat|no such table|schema mismatch|missing tables?/i.test(body);
    throw new FetchSchemaError(
      `${options.url} returned ${response.status} ${response.statusText}.` +
        (body ? ` The server said: ${body}` : '') +
        (needsMigration
          ? ' better-auth\'s database tables look missing: create them first (for example `npx @better-auth/cli migrate`).'
          : response.status >= 500
            ? ' Check the server log. If better-auth\'s database tables have not been created yet, run `npx @better-auth/cli migrate`.'
            : ' Check the server log.')
    );
  }

  const text = await response.text();
  let doc: any;
  try {
    doc = JSON.parse(text);
  } catch {
    const hint = /<html/i.test(text) ? ' It returned an HTML page (the reference UI?); use the JSON schema endpoint, e.g. /api/auth/open-api/generate-schema.' : '';
    throw new FetchSchemaError(`${options.url} did not return JSON.${hint}`);
  }
  if (!doc || typeof doc !== 'object' || !doc.paths || typeof doc.paths !== 'object') {
    throw new FetchSchemaError(`${options.url} returned JSON, but it is not an OpenAPI document (no \`paths\`).`);
  }
  doc['x-fetched-from'] = options.url;
  doc['x-fetched-at'] = new Date().toISOString();
  return doc;
}
