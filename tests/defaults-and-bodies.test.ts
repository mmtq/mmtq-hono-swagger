import { describe, it, expect } from 'vitest';
import { scan, HEADER } from './helpers';

const ERRORS = `
  export class AppError extends Error { constructor(public status: 400 | 404, message: string) { super(message); } }`;

const APP = (body: string) => `${HEADER}
  import type { Context } from 'hono';
  import { AppError } from './errors';
  const app = new Hono();
  app.onError((err, c) => err instanceof AppError ? c.json({ message: err.message }, err.status) : c.json({ message: 'x' }, 500));
  ${body}
  export default app;`;

const build = (body: string) => scan({ 'src/errors.ts': ERRORS, 'src/app.ts': APP(body) }, { entry: 'src/app.ts' }).doc;

describe('the status a response helper uses when the call leaves it out', () => {
  const doc = build(`
    type Success = 200 | 201 | 202;
    type Body<T> = { data: T };
    function byObject<T>(c: Context, { data, code = 200 }: { data?: T; code?: Success } = {}) {
      return c.json<Body<T>>({ data: data as T }, code);
    }
    function byPosition<T>(c: Context, data?: T, code: Success = 201) {
      return c.json<Body<T>>({ data: data as T }, code);
    }
    function plain(c: Context, code: Success = 200): Response { return c.json({ a: 1 }, code); }
    app.get('/plain', (c) => plain(c));
    app.get('/none', (c) => byObject(c));
    app.get('/empty', (c) => byObject(c, {}));
    app.get('/data', (c) => byObject(c, { data: 1 }));
    app.get('/passed', (c) => byObject(c, { code: 202 }));
    app.get('/position', (c) => byPosition(c, 1));
    app.get('/unknown/:n', (c) => byObject(c, { code: Number(c.req.param('n')) as Success }));
    app.get('/unknown-options/:n', (c) => { const options: { code?: Success } = JSON.parse(c.req.param('n')); return byObject(c, options); });
  `);
  const statuses = (path: string) => Object.keys((doc.paths[path] as any).get.responses);

  it('documents only the default', () => {
    expect(statuses('/none')).toEqual(['200']);
    expect(statuses('/empty')).toEqual(['200']);
    expect(statuses('/data')).toEqual(['200']);
    expect(statuses('/position')).toEqual(['201']);
    expect(statuses('/passed')).toEqual(['202']);
    expect(statuses('/plain')).toEqual(['200']);
  });

  it('keeps every status when the call may pass one', () => {
    expect(statuses('/unknown/{n}')).toEqual(['200', '201', '202']);
    expect(statuses('/unknown-options/{n}')).toEqual(['200', '201', '202']);
  });
});

describe('schemas destructured from a function that returns fields', () => {
  const doc = build(`
    const listQueryFields = () => ({
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(20),
    });
    const { page, limit: size } = listQueryFields();
    app.get('/list', (c) => c.json(z.object({ page, size }).parse(c.req.query())));
  `);

  it('keeps their constraints and defaults', () => {
    expect((doc.paths['/list'] as any).get.parameters).toEqual([
      { name: 'page', in: 'query', required: false, schema: { type: 'integer', minimum: 1, default: 1 } },
      { name: 'size', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
    ]);
  });
});

describe('a 400 with more than one cause', () => {
  const doc = build(`
    const first = (n: number) => { if (n > 1) throw new AppError(400, 'first'); return n; };
    const second = (n: number) => { if (n > 2) throw new AppError(400, 'second'); return n; };
    app.get('/thrown', (c) => c.json({ v: second(first(1)) }));
    app.get('/validated', zValidator('query', z.object({ q: z.string() })), (c) => c.json({ v: first(1) }));
    /** @response 400 Stated by hand */
    app.get('/stated', zValidator('query', z.object({ q: z.string() })), (c) => c.json({ v: first(1) }));
  `);
  const bad = (path: string) => (doc.paths[path] as any).get.responses['400'];

  it('names every message', () => {
    expect(bad('/thrown').description.split('; ').sort()).toEqual(['first', 'second']);
  });

  it('adds the validation error of a validator', () => {
    expect(bad('/validated').description).toBe('first; Validation error');
    expect(bad('/validated').content['application/json'].schema.anyOf).toHaveLength(2);
  });

  it('leaves a response stated by hand as written', () => {
    expect(bad('/stated').description).toBe('Stated by hand');
    expect(bad('/stated').content['application/json'].schema.anyOf).toBeUndefined();
  });
});

describe('a JSON body parsed by the handler', () => {
  const doc = build(`
    const Item = z.object({ name: z.string().min(2), n: z.number().default(1), owner: z.string() });
    app.post('/direct', async (c) => c.json({ v: Item.parse(await c.req.json()).n }));
    app.post('/stored', async (c) => { const raw = await c.req.json(); return c.json({ v: Item.parse(raw).n }); });
    app.post('/validated', zValidator('json', Item), (c) => c.text(''));
    app.post('/added', async (c) => c.json(Item.parse({ ...(await c.req.json()), owner: 'me' })));
    app.post('/safe', async (c) => { const r = Item.safeParse(await c.req.json()); return c.json({ ok: r.success }); });
    app.post('/caught', async (c) => c.json(Item.parse(await c.req.json().catch(() => ({})))));
    app.post('/array', async (c) => c.json(z.array(z.string()).parse(await c.req.json())));
    app.post('/either/:kind', async (c) => {
      const body = await c.req.json();
      if (c.req.param('kind') === 'a') return c.json(z.object({ a: z.string() }).parse(body));
      return c.json(z.object({ b: z.string() }).parse(body));
    });
    app.post('/unchecked', async (c) => c.json(await c.req.json()));
    app.post('/field', async (c) => { const { name } = await c.req.json(); return c.json({ v: z.string().parse(name) }); });
  `);
  const body = (path: string) => (doc.paths[path] as any).post.requestBody;
  const schema = (path: string) => body(path)?.content['application/json'].schema;
  const resolved = (s: any) => (s.$ref ? (doc.components!.schemas as any)[s.$ref.split('/').pop()] : s);

  it('is documented like a validated one', () => {
    expect(body('/direct')).toEqual(body('/validated'));
    expect(body('/stored')).toEqual(body('/validated'));
    expect(schema('/array')).toEqual({ type: 'array', items: { type: 'string' } });
  });

  it('leaves out the fields the handler sets', () => {
    expect(Object.keys(schema('/added').properties)).toEqual(['name', 'n']);
    expect(schema('/added').required).toEqual(['name']);
  });

  it('is optional when a bad or missing body is accepted', () => {
    expect(body('/safe').required).toBe(false);
    expect(schema('/safe').required).toBeUndefined();
    expect(body('/caught').required).toBe(false);
  });

  it('covers the fields of every schema it may be parsed with', () => {
    expect(Object.keys(resolved(schema('/either/{kind}')).properties).sort()).toEqual(['a', 'b']);
  });

  it('is not guessed without a schema for the whole body', () => {
    expect(body('/unchecked')).toBeUndefined();
    expect(body('/field')).toBeUndefined();
  });
});
