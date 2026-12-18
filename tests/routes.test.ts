import { describe, it, expect } from 'vitest';
import { scan, operations, HEADER } from './helpers';
import { toOpenApiPaths, mergePath, patternMatches } from '../src/adapters/hono/route-extractor';

describe('route detection', () => {
  it('leaves the docs routes (apiDocs / swaggerUI) out of the document without @openapi-ignore', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        declare function apiDocs(o: object): any;
        declare function swaggerUI(o: object): any;
        const app = new Hono();
        app.get('/ping', (c) => c.json({ ok: true }));
        app.get('/docs/openapi.json', apiDocs({ file: './openapi.json' }));
        app.get('/docs', swaggerUI({ url: '/docs/openapi.json' }));
        export default app;`
    });
    expect(operations(doc)).toEqual(['GET /ping']);
  });

  it('does not treat c.get(), Map#get(), Headers#get() or other .get/.delete calls as routes', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        const app = new Hono<{ Variables: { user: { id: string } } }>();
        const cache = new Map<string, string>();
        app.get('/me', (c) => {
          const user = c.get('user');
          c.req.raw.headers.get('authorization');
          cache.get('key');
          cache.delete('key');
          new URLSearchParams('').get('q');
          return c.json({ id: user.id });
        });
        export default app;`
    });
    expect(operations(doc)).toEqual(['GET /me']);
  });

  it('falls back to syntax when hono types cannot be resolved', () => {
    const { doc } = scan({
      'app.ts': `
        import { Hono } from 'hono';
        const app = new Hono();
        const m = new Map();
        app.get('/a', (c) => { c.get('user'); m.get('x'); return c.text('a'); });
        export default app;`
    }, { resolveTypes: false });
    expect(operations(doc)).toEqual(['GET /a']);
  });

  it('supports chained routes, app.on() and multiple paths', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        export const app = new Hono()
          .get('/a', (c) => c.json({ a: 1 }))
          .post('/b', (c) => c.json({ b: 1 }))
          .on(['PUT', 'PATCH'], ['/c', '/d'], (c) => c.text('ok'));`
    });
    expect(operations(doc)).toEqual(['GET /a', 'PATCH /c', 'PATCH /d', 'POST /b', 'PUT /c', 'PUT /d']);
  });

  it('applies basePath() prefixes', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        const app = new Hono().basePath('/api');
        app.get('/users', (c) => c.text('x'));
        const v2 = app.basePath('/v2');
        v2.get('/users', (c) => c.text('x'));`
    });
    expect(operations(doc)).toEqual(['GET /api/users', 'GET /api/v2/users']);
  });

  it('resolves nested, imported and chained sub-routers', () => {
    const { doc } = scan({
      'posts.ts': `${HEADER}
        const posts = new Hono().get('/', (c) => c.text('list')).get('/:postId', (c) => c.text('one'));
        export default posts;`,
      'users.ts': `${HEADER}
        import posts from './posts';
        export const users = new Hono();
        users.get('/:id', (c) => c.text('user'));
        users.route('/:id/posts', posts);`,
      'app.ts': `${HEADER}
        import { users } from './users';
        const app = new Hono();
        app.route('/api/users', users);
        export default app;`
    });
    expect(operations(doc)).toEqual([
      'GET /api/users/{id}',
      'GET /api/users/{id}/posts',
      'GET /api/users/{id}/posts/{postId}'
    ]);
    const op = doc.paths['/api/users/{id}/posts/{postId}'].get;
    expect(op.parameters.map((p: any) => p.name)).toEqual(['id', 'postId']);
  });

  it('handles mounting deeper than 10 levels and circular mounts without hanging', () => {
    const levels = Array.from({ length: 14 }, (_, i) => `const r${i} = new Hono();`).join('\n');
    const mounts = Array.from({ length: 13 }, (_, i) => `r${i}.route('/l${i + 1}', r${i + 1});`).join('\n');
    const { doc } = scan({
      'app.ts': `${HEADER}
        ${levels}
        r13.get('/leaf', (c) => c.text('x'));
        ${mounts}
        const a = new Hono(); const b = new Hono();
        a.route('/b', b); b.route('/a', a);
        b.get('/x', (c) => c.text('x'));`
    });
    expect(operations(doc)).toContain('GET /l1/l2/l3/l4/l5/l6/l7/l8/l9/l10/l11/l12/l13/leaf');
  });

  it('reports dynamic paths as unresolved instead of guessing', () => {
    const { result } = scan({
      'app.ts': `${HEADER}
        const app = new Hono();
        const build = (v: string) => '/' + v;
        app.get(build('x'), (c) => c.text('x'));`
    });
    expect(result.unresolved).toHaveLength(1);
    expect(result.unresolved[0].reason).toMatch(/Dynamic route path/);
  });

  it('resolves constant paths from variables, objects, enums and template literals', () => {
    const { doc } = scan({
      'routes.ts': `export const ROUTES = { users: '/users' } as const; export const V = 'v1';`,
      'app.ts': `${HEADER}
        import { ROUTES, V } from './routes';
        enum P { Health = '/health' }
        const app = new Hono();
        app.get(ROUTES.users, (c) => c.text('x'));
        app.get(\`/\${V}/items\`, (c) => c.text('x'));
        app.get(P.Health, (c) => c.text('x'));
        app.get('/a' + '/b', (c) => c.text('x'));`
    });
    expect(operations(doc)).toEqual(['GET /a/b', 'GET /health', 'GET /users', 'GET /v1/items']);
  });

  it('keeps the first of duplicate routes and flags the duplicate', () => {
    const { doc, result } = scan({
      'app.ts': `${HEADER}
        const app = new Hono();
        app.get('/x', (c) => c.text('first'));
        app.get('/x', (c) => c.json({ second: true }));`
    });
    expect(doc.paths['/x'].get.responses['200'].content['text/plain']).toBeDefined();
    expect(result.flagged[0].reason).toMatch(/Duplicate route/);
  });

  it('does not document app.all() but reports it', () => {
    const { doc, result } = scan({
      'app.ts': `${HEADER}
        const app = new Hono();
        app.all('/api/auth/*', (c) => c.text('x'));`
    });
    expect(operations(doc)).toEqual([]);
    expect(result.diagnostics!.some(d => /app\.all/.test(d.message))).toBe(true);
  });
});

describe('Hono path syntax', () => {
  it('converts params, regex constraints and optional params', () => {
    expect(toOpenApiPaths('/users/:id')).toEqual([{ path: '/users/{id}', params: ['id'], patterns: {} }]);
    expect(toOpenApiPaths('/post/:id{[0-9]+}')).toEqual([{ path: '/post/{id}', params: ['id'], patterns: { id: '[0-9]+' } }]);
    expect(toOpenApiPaths('/animal/:type?').map(v => v.path)).toEqual(['/animal', '/animal/{type}']);
    expect(toOpenApiPaths('/')[0].path).toBe('/');
  });

  it('merges paths like Hono', () => {
    expect(mergePath('/products', '/')).toBe('/products');
    expect(mergePath('/', '/x')).toBe('/x');
    expect(mergePath('/api/', '/x')).toBe('/api/x');
    expect(mergePath('', '')).toBe('/');
    expect(mergePath('/api', '*')).toBe('/api/*');
  });

  it('matches middleware patterns', () => {
    expect(patternMatches('*', '/anything')).toBe(true);
    expect(patternMatches('/api/*', '/api')).toBe(true);
    expect(patternMatches('/api/*', '/api/users/:id')).toBe(true);
    expect(patternMatches('/api/*', '/apix')).toBe(false);
    expect(patternMatches('/users/:id', '/users/:id')).toBe(true);
    expect(patternMatches('/admin/*', '/api/x')).toBe(false);
  });
});

describe('handlers', () => {
  it('reads responses from handlers declared elsewhere (controllers)', () => {
    const { doc } = scan({
      'schemas.ts': `import { z } from 'zod'; export const User = z.object({ id: z.string() });`,
      'controller.ts': `
        import type { Context } from 'hono';
        import { typed } from '../../../helpers/typed';
        import { User } from './schemas';
        export async function getUser(c: Context) { return typed(c, User, { id: '1' }); }
        export const deleteUser = (c: Context) => c.body(null, 204);`,
      'app.ts': `${HEADER}
        import { getUser, deleteUser } from './controller';
        const app = new Hono();
        app.get('/users/:id', getUser);
        app.delete('/users/:id', deleteUser);`
    });
    expect(doc.paths['/users/{id}'].get.responses['200'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/User' });
    expect(doc.paths['/users/{id}'].delete.responses['204']).toEqual({ description: 'No Content' });
  });

  it('infers c.json() response bodies and status codes from TypeScript types', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        const app = new Hono();
        app.get('/items/:id', (c) => {
          if (!c.req.param('id')) return c.json({ error: 'missing' }, 400);
          if (c.req.param('id') === 'x') return c.json({ error: 'nope' }, 404);
          return c.json({ id: c.req.param('id'), tags: ['a'], createdAt: new Date(), count: 1 as number | null });
        });`
    });
    const responses = doc.paths['/items/{id}'].get.responses;
    expect(Object.keys(responses).sort()).toEqual(['200', '400', '404']);
    expect(responses['200'].content['application/json'].schema).toEqual({
      type: 'object',
      properties: {
        id: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        createdAt: { type: 'string', format: 'date-time' },
        count: { type: 'number', nullable: true }
      },
      required: ['id', 'tags', 'createdAt', 'count']
    });
    expect(responses['404'].description).toBe('Not Found');
  });

  it('documents HTTPException and middleware responses, preferring typed() over inferred schemas', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        import { HTTPException } from 'hono/http-exception';
        import { typed } from '../../../helpers/typed';
        const Out = z.object({ ok: z.boolean() });
        const app = new Hono();
        app.get('/x', async (c, next) => { if (!c.req.header('x')) return c.json({ message: 'no' }, 403); await next(); }, (c) => {
          if (Math.random() > 1) throw new HTTPException(409, { message: 'Already exists' });
          return typed(c, Out, { ok: true });
        });`
    });
    const responses = doc.paths['/x'].get.responses;
    expect(responses['200'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/Out' });
    expect(responses['403']).toBeDefined();
    expect(responses['409'].description).toBe('Already exists');
  });

  it('expands factory.createHandlers() and validators stored in variables', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        import { createFactory } from 'hono/factory';
        const factory = createFactory();
        const Body = z.object({ name: z.string() });
        const validateBody = zValidator('json', Body);
        const handlers = factory.createHandlers(zValidator('query', z.object({ page: z.coerce.number().optional() })), (c) => c.json({ ok: 1 }));
        const app = new Hono();
        app.post('/a', validateBody, (c) => c.text('x'));
        app.get('/b', ...handlers);`
    });
    expect(doc.paths['/a'].post.requestBody.content['application/json'].schema).toEqual({ $ref: '#/components/schemas/Body' });
    expect(doc.paths['/b'].get.parameters).toEqual([{ name: 'page', in: 'query', required: false, schema: { type: 'number' } }]);
  });

  it('supports aliased and custom wrapper validators', () => {
    const { doc } = scan({
      'validate.ts': `
        import { zValidator } from '@hono/zod-validator';
        import type { ZodSchema } from 'zod';
        export const validate = <T extends ZodSchema>(target: 'json' | 'query', schema: T) =>
          zValidator(target, schema, (result, c) => { if (!result.success) return c.json({ error: 'bad' }, 422); });`,
      'app.ts': `${HEADER}
        import { zValidator as zv } from '@hono/zod-validator';
        import { validate } from './validate';
        const app = new Hono();
        app.post('/a', zv('json', z.object({ a: z.string() })), (c) => c.text('x'));
        app.post('/b', validate('json', z.object({ b: z.number() })), (c) => c.text('x'));`
    });
    expect(doc.paths['/a'].post.requestBody.content['application/json'].schema.properties).toEqual({ a: { type: 'string' } });
    expect(doc.paths['/b'].post.requestBody.content['application/json'].schema.properties).toEqual({ b: { type: 'number' } });
  });

  it('documents param, header and cookie validators', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        const app = new Hono();
        app.get('/u/:id',
          zValidator('param', z.object({ id: z.string().uuid() })),
          zValidator('header', z.object({ 'x-api-key': z.string(), authorization: z.string() })),
          zValidator('cookie', z.object({ theme: z.enum(['light', 'dark']).optional() })),
          (c) => c.text('x'));`
    });
    const params = doc.paths['/u/{id}'].get.parameters;
    expect(params).toEqual([
      { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
      { name: 'x-api-key', in: 'header', required: true, schema: { type: 'string' } },
      { name: 'theme', in: 'cookie', required: false, schema: { type: 'string', enum: ['light', 'dark'] } }
    ]);
  });

  it('uses form encodings and binary uploads for form validators', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        const app = new Hono();
        app.post('/upload', zValidator('form', z.object({ file: z.instanceof(File), note: z.string() })), (c) => c.text('x'));
        app.post('/login', zValidator('form', z.object({ user: z.string() })), (c) => c.text('x'));`
    });
    expect(Object.keys(doc.paths['/upload'].post.requestBody.content)).toEqual(['multipart/form-data']);
    expect(Object.keys(doc.paths['/login'].post.requestBody.content)).toEqual(['multipart/form-data', 'application/x-www-form-urlencoded']);
  });
});

describe('JSDoc', () => {
  it('attaches docs to chained routes individually', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        /**
         * List things
         * @tags Things
         */
        export const app = new Hono()
          .get('/a', (c) => c.text('x'))
          /**
           * Create a thing
           * Longer description here.
           * @operationId createThing
           */
          .post('/a', (c) => c.text('x'))
          .put('/a', (c) => c.text('x'));`
    });
    expect(doc.paths['/a'].get.summary).toBe('List things');
    expect(doc.paths['/a'].get.tags).toEqual(['Things']);
    expect(doc.paths['/a'].post.summary).toBe('Create a thing');
    expect(doc.paths['/a'].post.description).toBe('Longer description here.');
    expect(doc.paths['/a'].post.operationId).toBe('createThing');
    expect(doc.paths['/a'].put.summary).toBeUndefined();
  });

  it('supports @openapi-ignore, @deprecated, @response and @openapi-override', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        const ErrorBody = z.object({ message: z.string() });
        const app = new Hono();
        /** @openapi-ignore */
        app.get('/hidden', (c) => c.text('x'));
        /**
         * @deprecated
         * @response 404 {ErrorBody} Thing not found
         * @response 429 Slow down
         * @openapi-override {"responses": {"200": {"description": "Custom"}}}
         */
        app.get('/thing', (c) => c.text('x'));`
    });
    expect(doc.paths['/hidden']).toBeUndefined();
    const op = doc.paths['/thing'].get;
    expect(op.deprecated).toBe(true);
    expect(op.responses['404']).toEqual({ description: 'Thing not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorBody' } } } });
    expect(op.responses['429']).toEqual({ description: 'Slow down' });
    expect(op.responses['200'].description).toBe('Custom');
    expect(op.responses['200'].content['text/plain']).toBeDefined();
  });

  it('reports invalid JSON in tags instead of silently ignoring it', () => {
    const { result } = scan({
      'app.ts': `${HEADER}
        const app = new Hono();
        /** @openapi-override {not json} */
        app.get('/x', (c) => c.text('x'));`
    });
    expect(result.diagnostics!.some(d => /openapi-override/.test(d.message))).toBe(true);
  });
});

describe('router-level tags', () => {
  it('applies @tags on a router to all its routes; route @tags and nested routers override', () => {
    const { doc } = scan({
      'reviews.ts': `${HEADER}
        /** @tags Reviews */
        export const reviews = new Hono();
        reviews.get('/', (c) => c.text('x'));`,
      'variants.ts': `${HEADER}
        export const variants = new Hono();
        variants.get('/', (c) => c.text('x'));`,
      'products.ts': `${HEADER}
        import { reviews } from './reviews';
        import { variants } from './variants';
        /**
         * Product catalogue
         * @tags Products
         */
        const products = new Hono();
        products.get('/', (c) => c.text('x'));
        /** @tags Admin */
        products.delete('/:id', (c) => c.text('x'));
        products.route('/:id/reviews', reviews);
        products.route('/:id/variants', variants);
        export default products;`,
      'app.ts': `${HEADER}
        import products from './products';
        const app = new Hono();
        app.get('/health', (c) => c.text('ok'));
        app.route('/products', products);`
    });
    expect(doc.paths['/products'].get.tags).toEqual(['Products']);
    expect(doc.paths['/products/{id}'].delete.tags).toEqual(['Admin']);
    expect(doc.paths['/products/{id}/reviews'].get.tags).toEqual(['Reviews']);
    expect(doc.paths['/products/{id}/variants'].get.tags).toEqual(['Products']);
    expect(doc.paths['/health'].get.tags).toBeUndefined();
    // The router's description is not copied onto its routes
    expect(doc.paths['/products'].get.summary).toBeUndefined();
  });

  it('works for chained (RPC-style) routers', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        /** @tags Orders */
        export const orders = new Hono()
          .get('/', (c) => c.text('x'))
          .post('/', (c) => c.text('x'));`
    });
    expect(doc.paths['/'].get.tags).toEqual(['Orders']);
    expect(doc.paths['/'].post.tags).toEqual(['Orders']);
  });
});

describe('operation ids', () => {
  it('generates unique operation ids', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        const app = new Hono();
        app.get('/users/:id', (c) => c.text('x'));
        app.get('/users/:id{[0-9]+}/x', (c) => c.text('x'));
        app.get('/', (c) => c.text('x'));
        /** @operationId getUsersById */
        app.post('/other', (c) => c.text('x'));`
    });
    expect(doc.paths['/users/{id}'].get.operationId).toBe('getUsersById');
    expect(doc.paths['/'].get.operationId).toBe('getRoot');
    expect(doc.paths['/other'].post.operationId).toBe('getUsersById_2');
  });
});
