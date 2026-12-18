import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { generate } from '../src/index';
import { fetchOpenApiSchema, FetchSchemaError } from '../src/core/fetch-schema';
import { renderSwaggerUI } from '../helpers/swagger-ui';

// A real schema produced by better-auth's openAPI() + bearer() plugins (generateOpenAPISchema())
const BETTER_AUTH = path.join(__dirname, 'fixtures', 'better-auth.openapi.json');
const authDoc = () => JSON.parse(fs.readFileSync(BETTER_AUTH, 'utf-8'));

/** The SwaggerUIBundle({...}) options embedded in a generated page. */
const uiConfig = (html: string) => JSON.parse(html.match(/SwaggerUIBundle\((?:Object\.assign\()?(\{.*?\})(?:, \{ presets.*?\}\))?\);/s)![1].replace(/\\u003c/g, '<').replace(/\\u003e/g, '>').replace(/\\u0026/g, '&'));

describe('swaggerUi.specs: a definition selector next to your API (better-auth)', () => {
  let dir: string;
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const run = (swaggerUi: unknown, extra: Record<string, unknown> = {}) =>
    generate({ cwd: dir, config: { info: { title: 'My API', version: '1' }, entry: 'src/index.ts', outputDir: 'docs', swaggerUi: swaggerUi as any, ...extra } });
  const page = () => fs.readFileSync(path.join(dir, 'docs', 'index.html'), 'utf-8');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hono-swagger-specs-'));
    write('auth.openapi.json', JSON.stringify(authDoc()));
    write('src/index.ts', `import { Hono } from 'hono';
      const app = new Hono();
      app.get('/things', (c) => c.json([{ id: 1 }]));
      export default app;`);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('lists your API first and the extra file second; the file is copied next to the docs', async () => {
    const { files, diagnostics } = await run({ specs: [{ name: 'Better Auth', file: 'auth.openapi.json' }] });
    const config = uiConfig(page());
    expect(config.urls).toEqual([{ name: 'My API', url: 'openapi.json' }, { name: 'Better Auth', url: 'auth.openapi.json' }]);
    expect(config['urls.primaryName']).toBe('My API');
    expect(config.url).toBeUndefined();
    // the dropdown only exists in Swagger UI's standalone layout
    expect(page()).toContain('swagger-ui-standalone-preset.js');
    expect(page()).toContain("layout: 'StandaloneLayout'");
    expect(fs.existsSync(path.join(dir, 'docs', 'auth.openapi.json'))).toBe(true);
    expect(files.map(f => path.basename(f))).toContain('auth.openapi.json');
    expect(diagnostics.filter(d => d.level === 'warning')).toEqual([]);
    // your own spec stays clean: nothing from better-auth leaks into it
    const mine = JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'openapi.json'), 'utf-8'));
    expect(Object.keys(mine.paths)).toEqual(['/things']);
  });

  it('accepts a live url (as in a running app) and a custom primary name', async () => {
    await run({ primaryName: 'Application API', specs: [{ name: 'Better Auth', url: '/api/auth/open-api/generate-schema' }] });
    const config = uiConfig(page());
    expect(config.urls).toEqual([{ name: 'Application API', url: 'openapi.json' }, { name: 'Better Auth', url: '/api/auth/open-api/generate-schema' }]);
    expect(config['urls.primaryName']).toBe('Application API');
    expect(fs.existsSync(path.join(dir, 'docs', 'auth.openapi.json'))).toBe(false);
  });

  it('without specs the page is a single spec, as before', async () => {
    await run(true);
    const config = uiConfig(page());
    expect(config.url).toBe('openapi.json');
    expect(config.urls).toBeUndefined();
    expect(page()).not.toContain('standalone-preset');
  });

  it('a missing file is a warning and is left out of the selector (it would 404), never a crash', async () => {
    const { diagnostics } = await run({ specs: [{ name: 'Better Auth', file: 'nope.json' }, { name: 'Local', url: '/local.json' }] });
    expect(diagnostics.some(d => d.level === 'warning' && /nope\.json was not found/.test(d.message) && /left out of the selector/.test(d.message) && /auth-schema/.test(d.message))).toBe(true);
    expect(uiConfig(page()).urls).toEqual([{ name: 'My API', url: 'openapi.json' }, { name: 'Local', url: '/local.json' }]);
  });

  it('with only missing files there is no selector at all', async () => {
    await run({ specs: [{ name: 'Better Auth', file: 'nope.json' }] });
    expect(uiConfig(page()).urls).toBeUndefined();
    expect(page()).not.toContain('standalone-preset');
  });

  it('refuses to overwrite a generated file', async () => {
    write('openapi.json', '{}');
    const { diagnostics } = await run({ specs: [{ name: 'Mine', file: 'openapi.json' }] });
    expect(diagnostics.some(d => d.level === 'warning' && /would overwrite a generated file/.test(d.message))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'openapi.json'), 'utf-8')).paths).toHaveProperty('/things');
  });

  it('validates the options: exactly one of url or file', async () => {
    await expect(run({ specs: [{ name: 'X' }] })).rejects.toThrow(/exactly one of `url` or `file`/);
    await expect(run({ specs: [{ name: 'X', url: '/a', file: 'b.json' }] })).rejects.toThrow(/exactly one/);
  });
});

describe('swaggerUI() helper with a selector', () => {
  it('serves several definitions', () => {
    const html = renderSwaggerUI({ urls: [{ name: 'API', url: '/docs/openapi.json' }, { name: 'Better Auth', url: '/api/auth/open-api/generate-schema' }] });
    const config = uiConfig(html);
    expect(config.urls).toHaveLength(2);
    expect(config['urls.primaryName']).toBe('API');
    expect(config.url).toBeUndefined();
    expect(html).toContain('swagger-ui-standalone-preset.js');
    expect(html).toContain("layout: 'StandaloneLayout'");
  });
  it('still takes a single url, and needs one of the two', () => {
    expect(uiConfig(renderSwaggerUI({ url: '/x.json' })).url).toBe('/x.json');
    expect(() => renderSwaggerUI({})).toThrow(/url.*urls/);
  });
});

describe('fetchOpenApiSchema (auth-schema)', () => {
  const ok = (body: string, status = 200) => async () => new Response(body, { status });

  it('returns the document stamped with its origin and time', async () => {
    const doc = await fetchOpenApiSchema({ url: 'http://x.test/api/auth/open-api/generate-schema', fetchImpl: ok(JSON.stringify(authDoc())) });
    expect(Object.keys(doc.paths).length).toBeGreaterThan(20);
    expect(doc['x-fetched-from']).toBe('http://x.test/api/auth/open-api/generate-schema');
    expect(new Date(doc['x-fetched-at']).getTime()).toBeGreaterThan(0);
  });

  it('sends the given headers', async () => {
    let seen: Record<string, string> = {};
    await fetchOpenApiSchema({
      url: 'http://x.test/s', headers: { Cookie: 'a=b' },
      fetchImpl: (async (_u: any, init: any) => { seen = init.headers; return new Response('{"paths":{}}'); }) as any
    });
    expect(seen.Cookie).toBe('a=b');
  });

  it.each([
    [404, '{}', /404.*openAPI\(\)/s],
    [401, '{}', /--header/],
    [500, '{}', /500.*Check the server log/s]
  ])('explains HTTP %i', async (status, body, message) => {
    await expect(fetchOpenApiSchema({ url: 'http://x.test/s', fetchImpl: ok(body, status as number) })).rejects.toThrow(message as RegExp);
  });

  it('quotes what the server said and recognizes missing better-auth tables', async () => {
    const body = JSON.stringify({ message: 'SchemaMismatchError: Missing tables user, session. Run npx auth migrate' });
    await expect(fetchOpenApiSchema({ url: 'http://x.test/s', fetchImpl: ok(body, 500) })).rejects.toThrow(/The server said: .*Missing tables.*better-auth's database tables look missing.*migrate/s);
  });

  it('still points at migrate on a 500 whose body a custom onError has replaced', async () => {
    const body = JSON.stringify({ success: false, message: 'Internal server error', code: 'INTERNAL' });
    await expect(fetchOpenApiSchema({ url: 'http://x.test/s', fetchImpl: ok(body, 500) })).rejects.toThrow(/Internal server error.*@better-auth\/cli migrate/s);
  });

  it('explains an HTML page, JSON that is not OpenAPI, an unreachable server and a bad URL', async () => {
    await expect(fetchOpenApiSchema({ url: 'http://x.test/reference', fetchImpl: ok('<html></html>') })).rejects.toThrow(/HTML page/);
    await expect(fetchOpenApiSchema({ url: 'http://x.test/s', fetchImpl: ok('{"a":1}') })).rejects.toThrow(/not an OpenAPI document/);
    await expect(fetchOpenApiSchema({ url: 'http://x.test/s', fetchImpl: (async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }) as any }))
      .rejects.toThrow(/ECONNREFUSED.*server running/);
    await expect(fetchOpenApiSchema({ url: 'localhost:3000' })).rejects.toBeInstanceOf(FetchSchemaError);
  });
});
