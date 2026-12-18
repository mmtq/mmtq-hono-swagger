import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Hono } from 'hono';
import { generate } from '../src/index';
import { swaggerUI, apiDocs, docsEnabled } from '../helpers/index';

const SPEC = { openapi: '3.0.3', info: { title: 'T', version: '1' }, paths: { '/secret': {} } };

describe('runtime switches (like springdoc.swagger-ui.enabled / api-docs.enabled)', () => {
  const original = process.env.NODE_ENV;
  const env = (value: string | undefined) => { if (value === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = value; };
  afterEach(() => { env(original); vi.restoreAllMocks(); });

  const call = async (app: Hono, url: string) => app.request(url);

  it('docsEnabled: an explicit value wins, otherwise off only in production', () => {
    env('production');
    expect(docsEnabled()).toBe(false);
    expect(docsEnabled(true)).toBe(true);
    env('development');
    expect(docsEnabled()).toBe(true);
    expect(docsEnabled(false)).toBe(false);
    env(undefined);
    expect(docsEnabled()).toBe(true);
  });

  describe('swaggerUI()', () => {
    it('serves the page outside production', async () => {
      env('development');
      const res = await call(new Hono().get('/docs', swaggerUI({ url: '/docs/openapi.json' })), '/docs');
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('SwaggerUIBundle');
    });

    it('answers like a missing route in production, and your notFound handler runs', async () => {
      env('production');
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const app = new Hono().get('/docs', swaggerUI({ url: '/docs/openapi.json' }));
      app.notFound(c => c.text('custom not found', 404));
      const res = await call(app, '/docs');
      expect(res.status).toBe(404);
      expect(await res.text()).toBe('custom not found');
    });

    it('enabled: true serves it in production; enabled: false hides it in development', async () => {
      env('production');
      expect((await call(new Hono().get('/d', swaggerUI({ url: '/x', enabled: true })), '/d')).status).toBe(200);
      env('development');
      expect((await call(new Hono().get('/d', swaggerUI({ url: '/x', enabled: false })), '/d')).status).toBe(404);
    });

    it('is decided per request, so a flag set after startup (e.g. from config) is respected', async () => {
      let on = false;
      const app = new Hono().get('/d', swaggerUI({ url: '/x', get enabled() { return on; } }));
      expect((await call(app, '/d')).status).toBe(404);
      on = true;
      expect((await call(app, '/d')).status).toBe(200);
    });

    it('logs one line saying why, only when it was switched off by default', () => {
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      env('production');
      swaggerUI({ url: '/x' });
      expect(info).toHaveBeenCalledTimes(1);
      expect(String(info.mock.calls[0][0])).toMatch(/Swagger UI is disabled because NODE_ENV=production/);
      swaggerUI({ url: '/x', enabled: false });
      swaggerUI({ url: '/x', enabled: true });
      expect(info).toHaveBeenCalledTimes(1);
    });
  });

  describe('apiDocs()', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hono-swagger-prod-'));
      fs.writeFileSync(path.join(dir, 'openapi.json'), JSON.stringify(SPEC));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('serves a file, an object, a string and a function', async () => {
      env('development');
      const app = new Hono()
        .get('/file', apiDocs({ file: path.join(dir, 'openapi.json') }))
        .get('/obj', apiDocs({ spec: SPEC }))
        .get('/str', apiDocs({ spec: JSON.stringify(SPEC) }))
        .get('/fn', apiDocs({ spec: async () => SPEC }));
      for (const url of ['/file', '/obj', '/str', '/fn']) {
        const res = await call(app, url);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toMatch(/application\/json/);
        expect(await res.json()).toEqual(SPEC);
      }
    });

    it('in production it is a 404 that never touches the file or reveals the spec', async () => {
      env('production');
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const app = new Hono().get('/openapi.json', apiDocs({ file: path.join(dir, 'does-not-exist.json') }));
      const res = await call(app, '/openapi.json');
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain('secret');
    });

    it('a spec file that does not exist yet is a 503 that says to run generate, not a bare 500', async () => {
      const app = new Hono().get('/openapi.json', apiDocs({ file: path.join(dir, 'missing.json'), enabled: true }));
      const res = await call(app, '/openapi.json');
      expect(res.status).toBe(503);
      expect(await res.text()).toMatch(/hono-swagger generate/);
    });

    it('the two flags are independent: UI off with the document on, and the reverse', async () => {
      env('production');
      const app = new Hono()
        .get('/docs', swaggerUI({ url: '/openapi.json', enabled: false }))
        .get('/openapi.json', apiDocs({ spec: SPEC, enabled: true }));
      expect((await call(app, '/docs')).status).toBe(404);
      expect((await call(app, '/openapi.json')).status).toBe(200);
    });

    it('needs a file or a spec', () => {
      expect(() => apiDocs({})).toThrow(/file.*spec/);
    });
  });
});

describe('build-time switches in the config', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hono-swagger-prodcfg-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src/index.ts'), `import { Hono } from 'hono'; const app = new Hono(); app.get('/a', (c) => c.text('a')); export default app;`);
    fs.writeFileSync(path.join(dir, 'extra.json'), JSON.stringify(SPEC));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const run = async (extra: Record<string, unknown>) => {
    const out = await generate({ cwd: dir, config: { info: { title: 'T', version: '1' }, entry: 'src/index.ts', outputDir: 'docs', ...extra } });
    return { ...out, written: fs.existsSync(path.join(dir, 'docs')) ? fs.readdirSync(path.join(dir, 'docs')).sort() : [] };
  };

  it('writes the documents and the page by default', async () => {
    expect((await run({})).written).toEqual(['index.html', 'openapi.json', 'swagger.yaml']);
  });

  it('swaggerUi.enabled: false (or swaggerUi: false) keeps the documents but drops the page', async () => {
    expect((await run({ swaggerUi: { enabled: false } })).written).toEqual(['openapi.json', 'swagger.yaml']);
    expect((await run({ swaggerUi: false })).written).toEqual(['openapi.json', 'swagger.yaml']);
  });

  it('apiDocs.enabled: false writes nothing at all, not even the page that would have nothing to show', async () => {
    const { files, written } = await run({ apiDocs: { enabled: false } });
    expect(files).toEqual([]);
    expect(written).toEqual([]);
  });

  it('extra spec files are neither copied nor reported missing while the page is off', async () => {
    const specs = [{ name: 'Extra', file: 'extra.json' }, { name: 'Gone', file: 'gone.json' }];
    const off = await run({ swaggerUi: { enabled: false, specs } });
    expect(off.written).toEqual(['openapi.json', 'swagger.yaml']);
    expect(off.diagnostics.filter(d => d.level === 'warning')).toEqual([]);
    const on = await run({ swaggerUi: { specs: [specs[0]] } });
    expect(on.written).toContain('extra.json');
  });

  it('validates the options', async () => {
    await expect(run({ apiDocs: { enabled: 'no' } })).rejects.toThrow(/apiDocs\.enabled/);
  });
});
