import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { scan, operations } from './helpers';
import { generate, detectEntries } from '../src/index';

const ROUTER = (name: string, route = '/') =>
  `import { Hono } from 'hono'; export const ${name} = new Hono().get('${route}', (c) => c.text('${name}'));`;

describe('entry mode: following imports from the entry', () => {
  it('documents only what the served app mounts; unmounted routers are reported, unimported files not scanned', () => {
    const { doc, result, scannedFiles } = scan({
      'src/modules/users/users.routes.ts': ROUTER('users'),
      'src/modules/posts/posts.routes.ts': ROUTER('posts'),
      'src/modules/legacy/legacy.routes.ts': ROUTER('legacy', '/old'),
      'src/modules/index.ts': `export * from './users/users.routes'; export * from './posts/posts.routes'; export * from './legacy/legacy.routes';`,
      'src/app.ts': `import { Hono } from 'hono'; import { users, posts } from './modules';
        export const app = new Hono().basePath('/api').route('/users', users).route('/posts', posts);`,
      'src/index.ts': `import { serve } from '@hono/node-server'; import { app } from './app';
        serve({ fetch: app.fetch, port: 3000 });`,
      // never imported by the app: must not be scanned at all
      'src/scripts/seed.ts': ROUTER('seedApp', '/seed'),
      'src/test-utils.ts': ROUTER('testApp', '/test'),
    }, { entry: 'src/index.ts' });

    expect(operations(doc)).toEqual(['GET /api/posts', 'GET /api/users']);
    expect(scannedFiles).not.toContain('src/scripts/seed.ts');
    expect(scannedFiles).not.toContain('src/test-utils.ts');
    expect(result.servedApps).toBe(1);
    const warning = result.diagnostics!.find(d => /never mounted/.test(d.message));
    expect(warning?.message).toMatch(/legacy\.routes\.ts:1/);
    expect(warning?.message).toMatch(/1 operation\(s\) are left out/);
    expect(result.droppedOperations).toBe(1);
  });

  it.each([
    ['export default app', `export default app;`],
    ['export default { fetch }', `export default { fetch: app.fetch, port: 3000 };`],
    ['Bun.serve', `declare const Bun: any; Bun.serve({ fetch: app.fetch });`],
    ['Deno.serve', `declare const Deno: any; Deno.serve(app.fetch);`],
    ['handle(app)', `declare function handle(a: unknown): unknown; export const handler = handle(app);`],
    ['exported const', `export { app };`],
  ])('detects the served app: %s', (_, serveCode) => {
    const { doc, result } = scan({
      'src/users.ts': ROUTER('users'),
      'src/other.ts': ROUTER('other'),
      'src/index.ts': `import { Hono } from 'hono'; import { users } from './users'; import './other';
        const app = new Hono(); app.route('/users', users);
        ${serveCode}`,
    }, { entry: 'src/index.ts' });
    expect(operations(doc)).toEqual(['GET /users']);
    expect(result.servedApps).toBe(1);
  });

  it('follows side-effect imports that register routes on a shared app, and skips type-only imports', () => {
    const { doc, scannedFiles } = scan({
      'src/app.ts': `import { Hono } from 'hono'; export const app = new Hono();`,
      'src/routes/health.ts': `import { app } from '../app'; app.get('/health', (c) => c.text('ok'));`,
      'src/routes/users.ts': `import { app } from '../app'; app.get('/users', (c) => c.text('u'));`,
      'src/rpc-types.ts': `import { Hono } from 'hono'; export const typesOnly = new Hono().get('/types', (c) => c.text('x')); export type T = typeof typesOnly;`,
      'src/lazy.ts': ROUTER('lazy'),
      'src/index.ts': `import { app } from './app'; import './routes/health'; import './routes/users';
        import type { T } from './rpc-types';
        import { type T as T2 } from './rpc-types';
        export const load = () => import('./lazy');
        export default app;`,
    }, { entry: 'src/index.ts' });
    expect(operations(doc)).toEqual(['GET /health', 'GET /users']);
    expect(scannedFiles).not.toContain('src/rpc-types.ts');
    expect(scannedFiles).toContain('src/lazy.ts');
  });

  it('does not document a re-exported sub-router twice', () => {
    const { doc } = scan({
      'src/users.ts': ROUTER('users'),
      'src/index.ts': `import { Hono } from 'hono'; import { users } from './users';
        export { users } from './users';
        const app = new Hono().route('/users', users);
        export default app;`,
    }, { entry: 'src/index.ts' });
    expect(operations(doc)).toEqual(['GET /users']);
  });

  it('reports unmounted apps in glob mode (no entry) but still documents them', () => {
    const { doc, result } = scan({ 'a.ts': ROUTER('a', '/a'), 'b.ts': ROUTER('b', '/b') });
    expect(operations(doc)).toEqual(['GET /a', 'GET /b']);
    expect(result.diagnostics!.some(d => d.level === 'info' && /not mounted anywhere/.test(d.message))).toBe(true);
  });
});

describe('entry detection and fallback (CLI / generate)', () => {
  let dir: string;
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const config = (extra: Record<string, unknown> = {}) => ({ info: { title: 'T', version: '1' }, ...extra });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hono-swagger-entry-'));
    write('src/users.ts', ROUTER('users'));
    write('src/orphan.ts', ROUTER('orphan', '/orphan'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('detects src/index.ts, src/app.ts ... by convention (package.json TS entry first)', () => {
    write('src/index.ts', '');
    write('src/app.ts', '');
    expect(detectEntries(dir).map(p => path.basename(p))).toEqual(['index.ts', 'app.ts']);
    write('server/main.ts', '');
    write('package.json', JSON.stringify({ module: 'server/main.ts' }));
    expect(detectEntries(dir).map(p => path.relative(dir, p))).toEqual([path.join('server', 'main.ts')]);
  });

  it('uses the detected entry by default', async () => {
    write('src/index.ts', `import { Hono } from 'hono'; import { users } from './users';
      const app = new Hono(); app.route('/users', users); export default app;`);
    const { document, diagnostics } = await generate({ cwd: dir, config: config(), write: false });
    expect(Object.keys(document.paths)).toEqual(['/users']);
    expect(diagnostics.some(d => /Entry detected by convention/.test(d.message))).toBe(true);
  });

  it('falls back to scanning src/ when the detected entry serves no app', async () => {
    write('src/index.ts', `export * from './users';`); // a barrel, not a server
    write('src/server.ts', `export const notAnApp = 1;`);
    const { document, diagnostics } = await generate({ cwd: dir, config: config(), write: false });
    expect(Object.keys(document.paths).sort()).toEqual(['/', '/orphan']);
    expect(diagnostics.some(d => d.level === 'warning' && /all files under src\/ were scanned/.test(d.message))).toBe(true);
  });

  it('honours an explicit entry, and include when no entry is set', async () => {
    write('src/index.ts', `export * from './users';`);
    write('src/main.ts', `import { Hono } from 'hono'; import { users } from './users';
      export default new Hono().route('/v1', users);`);
    const byEntry = await generate({ cwd: dir, config: config({ entry: 'src/main.ts' }), write: false });
    expect(Object.keys(byEntry.document.paths)).toEqual(['/v1']);

    const byInclude = await generate({ cwd: dir, config: config({ include: ['src/orphan.ts'] }), write: false });
    expect(Object.keys(byInclude.document.paths)).toEqual(['/orphan']);
  });

  it('warns about a missing configured entry', async () => {
    const { diagnostics } = await generate({ cwd: dir, config: config({ entry: 'src/nope.ts' }), write: false });
    expect(diagnostics.some(d => /Entry file not found/.test(d.message))).toBe(true);
  });
});

describe('CI gate with routers that are left out', () => {
  it('counts the operations behind an unmounted router, not just the one missing mount', async () => {
    const { unresolvedPercent } = await import('../src/cli/report');
    const resolved = Array.from({ length: 19 }, () => ({})) as any;
    const percent = unresolvedPercent({ resolved, flagged: [], unresolved: [{ method: 'route' } as any], droppedOperations: 15 });
    expect(percent).toBeCloseTo((15 / 34) * 100, 5);
    expect(unresolvedPercent({ resolved, flagged: [], unresolved: [{} as any] })).toBeCloseTo((1 / 20) * 100, 5);
  });
});

describe('unmounted routers that are just unused code', () => {
  it('do not fail the CI gate when no mount failed', async () => {
    const { unresolvedPercent } = await import('../src/cli/report');
    const resolved = Array.from({ length: 5 }, () => ({})) as any;
    expect(unresolvedPercent({ resolved, flagged: [], unresolved: [], droppedOperations: 6 })).toBe(0);
  });
});
