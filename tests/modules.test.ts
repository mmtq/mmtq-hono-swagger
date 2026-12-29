import { describe, it, expect } from 'vitest';
import { scan, operations, HEADER } from './helpers';

describe('layered / modular project structure', () => {
  const files = {
    'src/modules/products/products.schema.ts': `import { z } from 'zod';
      export const Product = z.object({ id: z.string(), name: z.string() });
      export const CreateProduct = Product.omit({ id: true });`,
    'src/modules/products/products.service.ts': `import { z } from 'zod'; import { Product } from './products.schema';
      export const productService = {
        list: async (): Promise<z.infer<typeof Product>[]> => [],
        create: async (d: { name: string }): Promise<z.infer<typeof Product>> => ({ id: '1', ...d }),
      };`,
    'src/modules/products/products.controller.ts': `import type { Context } from 'hono';
      import { productService } from './products.service';
      export const listProducts = async (c: Context) => c.json(await productService.list());
      export const createProduct = async (c: Context) => c.json(await productService.create({ name: 'x' }), 201);`,
    'src/modules/products/products.routes.ts': `${HEADER}
      import { CreateProduct } from './products.schema';
      import { listProducts, createProduct } from './products.controller';
      /** @tags Products */
      export const productsRoutes = new Hono()
        .get('/', listProducts)
        .post('/', zValidator('json', CreateProduct), createProduct);`,
    'src/modules/products/index.ts': `export { productsRoutes } from './products.routes';`,
    'src/modules/users/users.routes.ts': `${HEADER}
      const users = new Hono();
      users.get('/:id', (c) => c.json({ id: c.req.param('id') }));
      export default users;`,
    'src/modules/index.ts': `export * from './products'; export { default as usersRoutes } from './users/users.routes';`,
    'src/routes.ts': `import { Hono } from 'hono';
      import { productsRoutes, usersRoutes } from './modules';
      export const api = new Hono().route('/products', productsRoutes).route('/users', usersRoutes);`,
    'src/app.ts': `import { Hono } from 'hono'; import { api } from './routes';
      const app = new Hono().basePath('/api');
      app.route('/v1', api);
      export default app;`,
  };
  const { doc, result } = scan(files);

  it('finds routes across modules, barrels, controllers and services', () => {
    expect(operations(doc)).toEqual([
      'GET /api/v1/products',
      'GET /api/v1/users/{id}',
      'POST /api/v1/products',
    ]);
    expect(doc.paths['/api/v1/products'].post.requestBody.content['application/json'].schema)
      .toEqual({ $ref: '#/components/schemas/CreateProduct' });
    expect(doc.paths['/api/v1/products'].post.responses['201']).toBeDefined();
    expect(doc.paths['/api/v1/products'].get.tags).toEqual(['Products']);
    expect(result.unresolved).toEqual([]);
  });
});

describe('modules registered in loops', () => {
  const routers = {
    'modules/a.ts': `import { Hono } from 'hono'; export const a = new Hono().get('/x', (c) => c.text('a'));`,
    'modules/b.ts': `import { Hono } from 'hono'; const b = new Hono(); b.post('/y', (c) => c.text('b')); export default b;`,
  };
  const IMPORTS = `import { Hono } from 'hono'; import { a } from './modules/a'; import b from './modules/b';`;

  it('for...of over a constant array of objects (also imported from another file)', () => {
    const { doc, result } = scan({
      ...routers,
      'modules/index.ts': `import { a } from './a'; import b from './b';
        export const modules = [{ path: '/a', router: a }, { path: '/b', router: b }] as const;`,
      'app.ts': `import { Hono } from 'hono'; import { modules } from './modules';
        const app = new Hono().basePath('/api');
        for (const m of modules) app.route(m.path, m.router);
        export default app;`,
    });
    expect(operations(doc)).toEqual(['GET /api/a/x', 'POST /api/b/y']);
    expect(result.unresolved).toEqual([]);
  });

  it('forEach with destructuring and template paths', () => {
    const { doc } = scan({
      ...routers,
      'app.ts': `${IMPORTS}
        const modules = [{ name: 'alpha', router: a }, { name: 'beta', router: b }];
        const app = new Hono();
        modules.forEach(({ name, router }) => { app.route(\`/v1/\${name}\`, router); });`,
    });
    expect(operations(doc)).toEqual(['GET /v1/alpha/x', 'POST /v1/beta/y']);
  });

  it('Object.entries over a constant object, tuples and spreads', () => {
    const { doc, result } = scan({
      ...routers,
      'app.ts': `${IMPORTS}
        const routes = { 'a': a, b };
        const extra = [['/c', a]] as const;
        const app = new Hono();
        for (const [path, router] of Object.entries(routes)) app.route('/e/' + path, router);
        for (const [path, router] of [...extra, ['/d', b]] as const) app.route(path, router);
        for (const key in routes) app.route(\`/k/\${key}\`, a);`,
    });
    expect(operations(doc)).toEqual(['GET /c/x', 'GET /e/a/x', 'GET /k/a/x', 'GET /k/b/x', 'POST /d/y', 'POST /e/b/y']);
    expect(result.unresolved).toEqual([]);
  });

  it('nested loops', () => {
    const { doc } = scan({
      ...routers,
      'app.ts': `${IMPORTS}
        const groups = [{ prefix: '/v1', modules: [{ path: '/a', router: a }] }, { prefix: '/v2', modules: [{ path: '/a', router: a }, { path: '/b', router: b }] }];
        const app = new Hono();
        for (const g of groups) for (const m of g.modules) app.route(g.prefix + m.path, m.router);`,
    });
    expect(operations(doc)).toEqual(['GET /v1/a/x', 'GET /v2/a/x', 'POST /v2/b/y']);
  });

  it('reports a loop over a non-constant value instead of guessing', () => {
    const { doc, result } = scan({
      ...routers,
      'app.ts': `${IMPORTS}
        declare function loadModules(): { path: string; router: Hono }[];
        const app = new Hono();
        for (const m of loadModules()) app.route(m.path, m.router);
        const list = [{ path: '/a', router: a }, { path: '/b', router: b }];
        function register(m: (typeof list)[number]) { app.route(m.path, m.router); }
        list.map(register);`,
    });
    expect(operations(doc).filter(o => o.includes('/a/') || o.includes('/b/'))).toEqual([]);
    expect(result.unresolved.map(u => u.reason)).toEqual(
      expect.arrayContaining([expect.stringMatching(/not a constant array/), 'Dynamic sub-router prefix'])
    );
  });
});

describe('items the 1.0.0 field report left untested', () => {
  const { doc, lint } = scan({
    'app.ts': `${HEADER}
      const shared = new Hono();
      shared.get('/items', zValidator('query', z.object({ active: z.stringbool().optional() })), (c) => c.json({ ok: true }));
      const app = new Hono();
      app.route('/v1', shared);
      app.route('/v2', shared);`,
  }, { assemble: { security: [{ Bearer: [] }], securitySchemes: { Bearer: { type: 'http', scheme: 'bearer' } } } });

  it('documents a router mounted at two paths twice, with unique operation ids', () => {
    expect(Object.keys(doc.paths)).toEqual(['/v1/items', '/v2/items']);
    expect(doc.paths['/v1/items']!.get!.operationId).not.toBe(doc.paths['/v2/items']!.get!.operationId);
  });

  it('documents z.stringbool() as a boolean and applies the global security', () => {
    const get = doc.paths['/v1/items']!.get as any;
    expect(get.parameters).toEqual([{ name: 'active', in: 'query', required: false, schema: { type: 'boolean' } }]);
    expect(doc.security).toEqual([{ Bearer: [] }]);
    expect(get.security).toBeUndefined();
    expect(get.responses['401']).toBeDefined();
    expect(lint).toEqual([]);
  });
});
