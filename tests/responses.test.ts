import { describe, it, expect } from 'vitest';
import { scan } from './helpers';

const LIB = `
  import type { Context } from 'hono';
  import { HTTPException } from 'hono/http-exception';
  import type { ContentfulStatusCode } from 'hono/utils/http-status';
  export interface ApiResponse<T> { success: boolean; message: string; data: T }
  export interface PaginatedApiResponse<T> extends ApiResponse<T[]> { meta: { page: number; total: number } }
  export interface ErrorResponse { success: false; message: string }

  export const ok = <T>(c: Context, data: T, message = 'OK', status: ContentfulStatusCode = 200) =>
    c.json<ApiResponse<T>>({ success: true, message, data }, status as 200);
  export const created = <T>(c: Context, data: T) => c.json<ApiResponse<T>>({ success: true, message: 'Created', data }, 201);
  export const fail = (c: Context, message: string, status: 400 | 404 | 409 = 400) => c.json<ErrorResponse>({ success: false, message }, status);
  export class Res {
    static success<T>(c: Context, data: T): Response { return c.json({ success: true, data }); }
    static noContent(c: Context): Response { return c.body(null, 204); }
  }

  export class ApiResult<T> {
    constructor(public readonly data: T, public readonly message = 'OK') {}
    static of<T>(data: T) { return new ApiResult(data); }
    get isEmpty() { return this.data == null; }
    #secret = 1;
    describe() { return this.message; }
  }
  export class Money { constructor(private cents: number) {} toJSON() { return { amount: this.cents / 100, currency: 'USD' }; } }

  export class AppError extends Error {
    constructor(public status: 400 | 401 | 404 | 409, message: string, public code = 'APP_ERROR') { super(message); }
  }
  export class NotFoundError extends AppError { constructor(what: string) { super(404, what + ' not found', 'NOT_FOUND'); } }
  export class ConflictError extends AppError { status = 409 as const; }
  export class Forbidden extends HTTPException { constructor() { super(403, { message: 'Forbidden' }); } }
`;

const USER = { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } }, required: ['id', 'name'] };
const json = (doc: any, path: string, status: number, method = 'get') =>
  doc.paths[path][method].responses[String(status)]?.content?.['application/json']?.schema;

describe('response helpers, generic envelopes and classes', () => {
  const { doc } = scan({
    'src/lib/response.ts': LIB,
    'src/app.ts': `
      import { Hono } from 'hono';
      import { ok, created, fail, Res, ApiResult, Money } from './lib/response';
      import type { ApiResponse, PaginatedApiResponse } from './lib/response';
      type User = { id: string; name: string };
      const users: User[] = [];
      const app = new Hono();
      app.get('/ok', (c) => ok(c, users));
      app.post('/created', (c) => created(c, users[0]));
      app.get('/maybe/:id', (c) => { const u = users[0]; if (!u) return fail(c, 'Not found', 404); return ok(c, u); });
      app.get('/static-helper', (c) => Res.success(c, users));
      app.delete('/static-helper', (c) => Res.noContent(c));
      app.get('/generic', (c) => c.json<ApiResponse<User[]>>({ success: true, message: 'ok', data: users }));
      app.get('/satisfies', (c) => c.json({ success: true, message: 'ok', data: users, meta: { page: 1, total: 0 } } satisfies PaginatedApiResponse<User>));
      app.get('/class', (c) => c.json(ApiResult.of(users)));
      app.get('/money', (c) => c.json({ price: new Money(100) }));
      export default app;`,
  }, { entry: 'src/app.ts' });

  it('reads body and status of helpers from Hono\'s TypedResponse, generics resolved', () => {
    expect(json(doc, '/ok', 200)).toEqual({
      type: 'object',
      properties: { success: { type: 'boolean' }, message: { type: 'string' }, data: { type: 'array', items: USER } },
      required: ['success', 'message', 'data'],
    });
    // c.json<T>(data, 201): the status is not in the type, so it is read from the helper's body
    expect(Object.keys(doc.paths['/created'].post.responses)).toEqual(['201']);
    expect(json(doc, '/created', 201, 'post').properties.data).toEqual(USER);
  });

  it('documents every branch, using the status passed to the helper', () => {
    expect(Object.keys(doc.paths['/maybe/{id}'].get.responses).sort()).toEqual(['200', '404']);
    expect(json(doc, '/maybe/{id}', 404).properties.success).toEqual({ type: 'boolean', enum: [false] });
  });

  it('follows helpers declared as returning a plain Response', () => {
    expect(json(doc, '/static-helper', 200).properties.success).toEqual({ type: 'boolean', enum: [true] });
    expect(doc.paths['/static-helper'].delete.responses['204']).toBeDefined();
  });

  it('uses the declared type of c.json<T>() and satisfies', () => {
    expect(json(doc, '/generic', 200).properties.success).toEqual({ type: 'boolean' });
    expect(json(doc, '/satisfies', 200).properties.meta.required).toEqual(['page', 'total']);
  });

  it('documents class instances the way JSON.stringify serializes them', () => {
    const s = json(doc, '/class', 200);
    expect(Object.keys(s.properties).sort()).toEqual(['data', 'message']); // no getter, #private or method
    expect(json(doc, '/money', 200).properties.price).toEqual({
      type: 'object', properties: { amount: { type: 'number' }, currency: { type: 'string' } }, required: ['amount', 'currency'],
    });
  });
});

describe('thrown errors and app.onError', () => {
  const routes = `
    app.get('/direct/:id', (c) => { if (!c.req.param('id')) throw new AppError(400, 'Bad id'); return c.json({ id: '1' }); });
    app.get('/subclass', () => { throw new NotFoundError('User'); });
    app.get('/field', () => { throw new ConflictError(400, 'dup'); });
    app.get('/service/:id', async (c) => c.json(await userService.get(c.req.param('id'))));
    app.get('/http', () => { throw new HTTPException(401, { message: 'Login first' }); });
    app.get('/http-subclass', () => { throw new Forbidden(); });
    app.get('/plain', () => { throw new Error('boom'); });`;
  const files = (onError: string) => ({
    'src/lib/response.ts': LIB,
    'src/services/user.service.ts': `
      import { NotFoundError } from '../lib/response';
      const find = (id: string) => (id === '1' ? { id } : null);
      const mustFind = (id: string) => { const u = find(id); if (!u) throw new NotFoundError('User ' + id); return u; };
      export const userService = { async get(id: string) { return mustFind(id); } };`,
    'src/app.ts': `
      import { Hono } from 'hono';
      import { HTTPException } from 'hono/http-exception';
      import { AppError, NotFoundError, ConflictError, Forbidden, fail } from './lib/response';
      import { userService } from './services/user.service';
      const app = new Hono();
      ${onError}
      ${routes}
      export default app;`,
  });

  const ERROR_BODY = {
    type: 'object',
    properties: { success: { type: 'boolean', enum: [false] }, message: { type: 'string' }, code: { type: 'string' } },
    required: ['success', 'message', 'code'],
  };

  const { doc } = scan(files(`
    app.onError((err, c) => {
      if (err instanceof AppError) return c.json({ success: false as const, message: err.message, code: err.code }, err.status);
      if (err instanceof HTTPException) return c.json({ success: false as const, message: err.message, code: 'HTTP' }, err.status);
      return c.json({ success: false as const, message: 'Internal error', code: 'INTERNAL' }, 500);
    });`), { entry: 'src/app.ts' });

  it('finds the status of custom errors: constructor argument, super(404) and status fields', () => {
    expect(Object.keys(doc.paths['/direct/{id}'].get.responses).sort()).toEqual(['200', '400']);
    expect(Object.keys(doc.paths['/subclass'].get.responses)).toContain('404');
    expect(Object.keys(doc.paths['/field'].get.responses)).toContain('409');
  });

  it('uses the body the onError handler returns for that status', () => {
    expect(json(doc, '/direct/{id}', 400)).toEqual(ERROR_BODY);
    expect(json(doc, '/subclass', 404)).toEqual(ERROR_BODY);
    // HTTPException's status is a wide type in onError, so that branch applies to any status
    expect(json(doc, '/http', 401)).toEqual(ERROR_BODY);
    expect(json(doc, '/http-subclass', 403)).toEqual(ERROR_BODY);
  });

  it('follows errors thrown in services called by the handler', () => {
    expect(json(doc, '/service/{id}', 404)).toEqual(ERROR_BODY);
  });

  it('ignores errors without a known status', () => {
    expect(Object.keys(doc.paths['/plain'].get.responses)).not.toContain('500');
  });

  it('without onError: HTTPException is documented as text, custom errors are not (Hono answers 500)', () => {
    const { doc: plain } = scan(files(''), { entry: 'src/app.ts' });
    expect(plain.paths['/http'].get.responses['401'].content['text/plain']).toBeDefined();
    expect(plain.paths['/http'].get.responses['401'].description).toBe('Login first');
    expect(plain.paths['/http-subclass'].get.responses['403']).toBeDefined();
    expect(plain.paths['/subclass'].get.responses['404']).toBeUndefined();
  });

  it('a router\'s own onError wins over the parent\'s', () => {
    const { doc: nested } = scan({
      'src/lib/response.ts': LIB,
      'src/app.ts': `
        import { Hono } from 'hono';
        import { NotFoundError } from './lib/response';
        const admin = new Hono();
        admin.onError((err, c) => c.text('admin error', 404));
        admin.get('/x', () => { throw new NotFoundError('X'); });
        const app = new Hono();
        app.onError((err, c) => c.json({ error: err.message }, 404));
        app.get('/y', () => { throw new NotFoundError('Y'); });
        app.route('/admin', admin);
        export default app;`,
    }, { entry: 'src/app.ts' });
    expect(nested.paths['/admin/x'].get.responses['404'].content['text/plain']).toBeDefined();
    expect(json(nested, '/y', 404)).toEqual({ type: 'object', properties: { error: { type: 'string' } }, required: ['error'] });
  });
});

describe('automatic responses on protected and validated routes', () => {
  const app = `
    import { Hono } from 'hono';
    import { z } from 'zod';
    import { zValidator } from '@hono/zod-validator';
    const app = new Hono();
    app.onError((err, c) => c.json({ success: false as const, message: err.message, code: 'ERR' }, 401));
    /** @security Bearer */
    app.get('/secret', (c) => c.json({ ok: true }));
    app.post('/items', zValidator('json', z.object({ name: z.string() })), (c) => c.json({ ok: true }));
    export default app;`;
  const assemble = { securitySchemes: { Bearer: { type: 'http' as const, scheme: 'bearer' } } };

  it('the 401 carries the body the app\'s onError answers', () => {
    const { doc } = scan({ 'src/app.ts': app }, { entry: 'src/app.ts', assemble });
    expect(doc.paths['/secret'].get.responses['401'].content['application/json'].schema.properties.code).toEqual({ type: 'string' });
  });

  it('the 401 has no body when there is no onError', () => {
    const { doc } = scan({ 'src/app.ts': app.replace(/app\.onError.*\n/, '') }, { entry: 'src/app.ts', assemble });
    expect(doc.paths['/secret'].get.responses['401']).toEqual({ description: 'Unauthorized' });
  });

  it('the validation error body follows the Zod major: Zod 4 sends { name, message }, Zod 3 adds issues', () => {
    const body = (zodMajor?: number) => scan({ 'src/app.ts': app.replace(/app\.onError.*\n/, '') }, { entry: 'src/app.ts', assemble: { ...assemble, zodMajor } })
      .doc.paths['/items'].post.responses['400'].content['application/json'].schema.properties.error.properties;
    expect(Object.keys(body(4))).toEqual(['name', 'message']);
    expect(Object.keys(body(3))).toEqual(['name', 'issues']);
    expect(Object.keys(body(undefined))).toEqual(['name', 'issues']);
  });
});

describe('status set with c.status() and errors found through shared helpers', () => {
  const { doc } = scan({
    'src/lib/response.ts': LIB,
    'src/app.ts': `
      import { Hono } from 'hono';
      import { HTTPException } from 'hono/http-exception';
      const app = new Hono();
      app.post('/made', (c) => { c.status(201); return c.json({ id: '1' }); });
      app.get('/branch', (c) => {
        if (!c.req.query('x')) { c.status(404); return c.json({ error: 'none' }); }
        return c.json({ id: '1' });
      });
      app.get('/explicit', (c) => { c.status(202); return c.json({ id: '1' }, 201); });

      function requireDoc(id: string) { if (!id) throw new HTTPException(404, { message: 'Doc' }); return { id }; }
      function loadDoc(id: string) { return requireDoc(id); }
      function ownerOf(id: string) { return loadDoc(id).id; }
      function assertCanEdit(id: string) { if (ownerOf(id) !== 'me') throw new HTTPException(403, { message: 'no' }); }
      app.put('/docs/:id', (c) => { assertCanEdit('1'); return c.json(loadDoc('1')); });
      export default app;`,
  }, { entry: 'src/app.ts' });

  it('uses c.status() set earlier in the same block as the response', () => {
    expect(Object.keys(doc.paths['/made'].post.responses)).toEqual(['201']);
  });

  it('does not leak a status set inside a branch to the code after it', () => {
    expect(Object.keys(doc.paths['/branch'].get.responses).sort()).toEqual(['200', '404']);
  });

  it('prefers the status passed to c.json() over c.status()', () => {
    expect(Object.keys(doc.paths['/explicit'].get.responses)).toEqual(['201']);
  });

  it('finds an error that a handler reaches both directly and through a deeper call', () => {
    expect(Object.keys(doc.paths['/docs/{id}'].put.responses)).toEqual(expect.arrayContaining(['200', '403', '404']));
  });
});

describe('zValidator hooks', () => {
  const { doc } = scan({
    'src/app.ts': `
      import { Hono } from 'hono';
      import { z } from 'zod';
      import { zValidator } from '@hono/zod-validator';
      const Body = z.object({ name: z.string() });
      const app = new Hono();
      app.post('/hooked', zValidator('json', Body, (result, c) => {
        if (!result.success) return c.json({ errors: ['bad'] }, 422);
      }), (c) => c.json({ ok: true }, 201));
      app.post('/plain', zValidator('json', Body), (c) => c.json({ ok: true }, 201));
      const log = (_r: unknown) => {};
      app.post('/silent', zValidator('json', Body, (result) => { log(result); }), (c) => c.json({ ok: true }, 201));
      export default app;`,
  }, { entry: 'src/app.ts' });

  it('documents what the hook answers instead of the generic 400', () => {
    expect(Object.keys(doc.paths['/hooked'].post.responses).sort()).toEqual(['201', '422']);
    expect(json(doc, '/hooked', 422, 'post').properties.errors).toBeDefined();
  });

  it('keeps the generic 400 without a hook, or when the hook answers nothing', () => {
    expect(Object.keys(doc.paths['/plain'].post.responses).sort()).toEqual(['201', '400']);
    expect(Object.keys(doc.paths['/silent'].post.responses).sort()).toEqual(['201', '400']);
  });
});

describe('zValidator hooks on routes with several validators', () => {
  const { doc } = scan({
    'src/app.ts': `
      import { Hono } from 'hono';
      import { z } from 'zod';
      import { zValidator } from '@hono/zod-validator';
      import { HTTPException } from 'hono/http-exception';
      const Body = z.object({ name: z.string() });
      const Id = z.object({ id: z.string().uuid() });
      const app = new Hono();
      app.patch('/mixed/:id', zValidator('param', Id), zValidator('json', Body, (r, c) => {
        if (!r.success) return c.json({ errors: ['bad'] }, 422);
      }), (c) => c.json({ ok: true }));
      app.post('/throws', zValidator('json', Body, (r) => {
        if (!r.success) throw new HTTPException(422, { message: 'invalid' });
      }), (c) => c.json({ ok: true }, 201));
      export default app;`,
  }, { entry: 'src/app.ts' });

  it('keeps the generic 400 for a validator that has no hook', () => {
    expect(Object.keys(doc.paths['/mixed/{id}'].patch.responses).sort()).toEqual(['200', '400', '422']);
  });

  it('uses the error a hook throws instead of the generic 400', () => {
    expect(Object.keys(doc.paths['/throws'].post.responses).sort()).toEqual(['201', '422']);
  });
});

describe('helpers that take the status inside an options object', () => {
  const { doc } = scan({
    'src/lib/http.ts': `
      import type { Context } from 'hono';
      import type { ContentfulStatusCode, SuccessStatusCode } from 'hono/utils/http-status';
      type Success = Extract<ContentfulStatusCode, SuccessStatusCode>;
      export interface Body<T> { code: ContentfulStatusCode; message: string; data: T | null }
      export interface PageBody<T> { code: Success; message: string; data: T[]; pagination: { total: number } }
      export const ApiResponse = <T>(c: Context, { code, message, data = null }: { code: ContentfulStatusCode; message: string; data?: T | null }) =>
        c.json<Body<T>>({ code, message, data }, code);
      export const PaginatedApiResponse = <T>(c: Context, { code, message, items, total }: { code: Success; message: string; items: T[]; total: number }) =>
        c.json<PageBody<T>>({ code, message, data: items, pagination: { total } }, code);`,
    'src/app.ts': `
      import { Hono } from 'hono';
      import { ApiResponse, PaginatedApiResponse } from './lib/http';
      interface Campus { id: string; name: string }
      const app = new Hono();
      app.get('/campuses', (c) => PaginatedApiResponse(c, { code: 200, message: 'ok', items: [] as Campus[], total: 0 }));
      app.get('/campuses/:id', (c) => {
        const campus = undefined as Campus | undefined;
        if (!campus) return ApiResponse(c, { code: 404, message: 'Not found' });
        return ApiResponse(c, { code: 200, message: 'ok', data: campus });
      });
      app.post('/campuses', (c) => ApiResponse(c, { code: 201, message: 'created', data: { id: '1', name: 'x' } as Campus }));
      export default app;`,
  }, { entry: 'src/app.ts' });

  it('documents the status the call passes, not every status the helper accepts', () => {
    expect(Object.keys(doc.paths['/campuses'].get.responses)).toEqual(['200']);
    expect(Object.keys(doc.paths['/campuses'].post.responses)).toEqual(['201']);
    expect(Object.keys(doc.paths['/campuses/{id}'].get.responses).sort()).toEqual(['200', '404']);
  });

  it('keeps the body schema of each branch', () => {
    expect(json(doc, '/campuses', 200).properties.pagination).toBeDefined();
    expect(json(doc, '/campuses/{id}', 200).properties.data).toBeDefined();
  });
});
