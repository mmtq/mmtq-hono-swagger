import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { generate, loadConfig, ConfigError } from '../src/index';
import { renderSwaggerUiHtml } from '../src/core/output/swagger-ui';
import { createStaticServer } from '../src/cli/commands/serve';
import { cleanAction } from '../src/cli/commands/clean';
import { renderSwaggerUI } from '../helpers/swagger-ui';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hono-swagger-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), `
    import { Hono } from 'hono';
    const shared = { type: 'x' };
    const app = new Hono();
    app.get('/a', (c) => c.json({ a: shared, b: shared }));
    export default app;
  `);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('config loading', () => {
  it('reports a clear error when no config exists', async () => {
    await expect(loadConfig(dir)).rejects.toThrow(/Could not find a config file/);
  });

  it('reports validation errors with their path', async () => {
    fs.writeFileSync(path.join(dir, 'openapi.config.json'), JSON.stringify({ info: { title: 'x' } }));
    await expect(loadConfig(dir)).rejects.toThrow(/info\.version/);
  });

  it('reports syntax errors in TS configs instead of continuing with an undefined config', async () => {
    fs.writeFileSync(path.join(dir, 'openapi.config.ts'), 'export default {');
    await expect(loadConfig(dir)).rejects.toBeInstanceOf(ConfigError);
  });

  it('loads TS configs (default export, async factory) and resolves paths against the config directory', async () => {
    fs.writeFileSync(path.join(dir, 'openapi.config.ts'), `
      export default async () => ({ info: { title: 'T', version: '1' }, include: ['src/**/*.ts'], outputDir: 'out', formats: ['yaml'] });
    `);
    const result = await generate({ cwd: dir });
    expect(result.files.map(f => path.relative(dir, f)).sort()).toEqual([path.join('out', 'index.html'), path.join('out', 'swagger.yaml')]);
    // Swagger UI must point at the YAML file when JSON output is disabled
    expect(fs.readFileSync(path.join(dir, 'out', 'index.html'), 'utf-8')).toContain('"url":"swagger.yaml"');
    // No YAML anchors for shared objects
    expect(fs.readFileSync(path.join(dir, 'out', 'swagger.yaml'), 'utf-8')).not.toMatch(/&ref|\*ref/);
  });
});

describe('outputs', () => {
  it('escapes values embedded in the Swagger UI page', () => {
    const html = renderSwaggerUiHtml("x'</script><script>alert(1)</script>", { title: '<b>"API"</b>' });
    expect(html).not.toContain('</script><script>alert(1)');
    expect(html).toContain('&lt;b&gt;&quot;API&quot;&lt;/b&gt;');
    const helperHtml = renderSwaggerUI({ url: "'</script>", withCredentials: true });
    expect(helperHtml).not.toContain("'</script>");
    expect(helperHtml).toContain('"withCredentials":true');
  });

  it('adds a "Copy JSON" button per operation to both Swagger UI pages, as valid script', () => {
    for (const html of [renderSwaggerUiHtml('openapi.json'), renderSwaggerUI({ url: '/openapi.json' }), renderSwaggerUI({ urls: [{ name: 'A', url: '/a.json' }] })]) {
      expect(html).toContain('hs-copy-json');
      const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
      expect(() => new Function(script)).not.toThrow();
    }
  });
});

describe('cli safety', () => {
  it('serve does not leak files outside the output directory', async () => {
    const out = path.join(dir, 'docs');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'index.html'), 'ok');
    fs.mkdirSync(path.join(dir, 'docs-secret'));
    fs.writeFileSync(path.join(dir, 'docs-secret', 'key.txt'), 'secret');

    const server = createStaticServer(out);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`).then(async r => ({ status: r.status, body: await r.text() }));
    try {
      expect(await get('/')).toEqual({ status: 200, body: 'ok' });
      expect((await get('/index.html?x=1')).status).toBe(200);
      for (const attack of ['/../docs-secret/key.txt', '/%2e%2e/docs-secret/key.txt', '/..%2fdocs-secret%2fkey.txt']) {
        const res = await get(attack);
        expect(res.body).not.toBe('secret');
      }
    } finally {
      server.close();
    }
  });

  it('clean refuses to delete the project directory', async () => {
    fs.writeFileSync(path.join(dir, 'openapi.config.json'), JSON.stringify({ info: { title: 'x', version: '1' }, outputDir: '.' }));
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await expect(cleanAction()).rejects.toThrow(/Refusing to delete/);
    } finally {
      process.chdir(cwd);
    }
    expect(fs.existsSync(path.join(dir, 'src', 'app.ts'))).toBe(true);
  });
});
