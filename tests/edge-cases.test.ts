import { describe, it, expect } from 'vitest';
import { scan, HEADER } from './helpers';

const params = (op: any) => (op.parameters ?? []).map((p: any) => [p.name, p.in, p.required]);
const schemaOf = (op: any, name: string) => op.parameters.find((p: any) => p.name === name).schema;
const FILE = { type: 'string', format: 'binary' };

describe('factory edge cases', () => {
  const { doc, result } = scan({
    'app.ts': `${HEADER}
      const sortBy = ({ keys, max = 100 }: { keys: readonly [string, ...string[]]; max?: number }) =>
        ({ sort: z.enum(keys).optional(), limit: z.number().max(max) });
      const viaOptions = (options: { keys: readonly [string, ...string[]]; item: z.ZodTypeAny }) =>
        z.object({ sort: z.enum(options.keys), item: options.item });
      function block(keys: readonly [string, ...string[]]) {
        const base = { page: z.number().optional() };
        return { ...base, sort: z.enum(keys) };
      }
      const withId = (keys: readonly string[]) => ({ sort: z.enum([...keys, 'id']) });
      class Fields { static upTo(max: number) { return { n: z.number().max(max) }; } }
      const page = <T extends z.ZodTypeAny>(item: T) => z.object({ items: z.array(item) });
      const pageTwice = <T extends z.ZodTypeAny>(item: T) => page(page(item));
      const tree = (leaf: z.ZodTypeAny): z.ZodTypeAny => z.object({ leaf, child: tree(leaf) });
      const v = <T extends z.ZodTypeAny>(schema: T) => zValidator('query', schema);
      const app = new Hono();
      app.get('/defaults', v(z.object({ ...sortBy({ keys: ['a', 'b'] }) })), (c) => c.text(''));
      app.get('/given', v(z.object({ ...sortBy({ keys: ['a'], max: 5 }) })), (c) => c.text(''));
      app.get('/options', v(viaOptions({ keys: ['a'], item: z.string().max(3) })), (c) => c.text(''));
      app.get('/block', v(z.object({ ...block(['a']) })), (c) => c.text(''));
      app.get('/spread-keys', v(z.object(withId(['a']))), (c) => c.text(''));
      app.get('/static', v(z.object({ ...Fields.upTo(4) })), (c) => c.text(''));
      app.get('/override', v(z.object({ ...block(['a']), sort: z.number() })), (c) => c.text(''));
      app.post('/nested', zValidator('json', page(page(z.string()))), (c) => c.text(''));
      app.post('/twice', zValidator('json', pageTwice(z.string())), (c) => c.text(''));
      app.post('/tree', zValidator('json', tree(z.string())), (c) => c.text(''));`,
  });
  const get = (path: string) => doc.paths[path]!.get as any;
  const json = (path: string) => (doc.paths[path]!.post as any).requestBody.content['application/json'].schema;

  it('reads options passed as an object, destructured or not', () => {
    expect(schemaOf(get('/defaults'), 'sort')).toEqual({ type: 'string', enum: ['a', 'b'] });
    expect(schemaOf(get('/defaults'), 'limit')).toEqual({ type: 'number', maximum: 100 });
    expect(schemaOf(get('/given'), 'limit')).toEqual({ type: 'number', maximum: 5 });
    expect(schemaOf(get('/options'), 'sort')).toEqual({ type: 'string', enum: ['a'] });
    expect(schemaOf(get('/options'), 'item')).toEqual({ type: 'string', maxLength: 3 });
  });

  it('reads block bodies, spread keys, static methods and overridden fields', () => {
    expect(params(get('/block'))).toEqual([['page', 'query', false], ['sort', 'query', true]]);
    expect(schemaOf(get('/spread-keys'), 'sort')).toEqual({ type: 'string', enum: ['a', 'id'] });
    expect(schemaOf(get('/static'), 'n')).toEqual({ type: 'number', maximum: 4 });
    expect(schemaOf(get('/override'), 'sort')).toEqual({ type: 'number' });
  });

  it('allows a factory inside itself, and stops at a recursive one', () => {
    const inner = { type: 'object', properties: { items: { type: 'array', items: { type: 'string' } } }, required: ['items'] };
    expect(json('/nested').properties.items.items).toEqual(inner);
    expect(json('/twice').properties.items.items).toEqual(inner);
    expect(json('/tree').properties.leaf).toEqual({ type: 'string' });
    expect(result.diagnostics!.filter(d => d.level === 'warning')).toEqual([]);
  });
});

describe('input edge cases', () => {
  const { doc } = scan({
    'app.ts': `${HEADER}
      import type { Context } from 'hono';
      import { HTTPException } from 'hono/http-exception';
      const List = z.object({ page: z.coerce.number().default(1), q: z.string() });
      const id = (c: Context, name = 'campusId') => z.coerce.number().parse(c.req.query(name));
      const loop = (c: Context): number => { z.string().parse(c.req.query('r')); return loop(c); };
      const tenant = async (c: Context, next: () => Promise<void>) => { z.string().uuid().parse(c.req.header('X-Tenant')); await next(); };
      const app = new Hono();
      app.get('/error', (c) => { const r = z.string().safeParse(c.req.query('a')); if (r.error) throw new HTTPException(400); return c.json(1); });
      app.get('/error-destructured', (c) => { const { data, error } = z.string().safeParse(c.req.query('a')); if (error) return c.json({}, 400); return c.json(data); });
      app.get('/else', (c) => { const r = z.string().safeParse(c.req.query('a')); if (r.success) { return c.json(1); } else { return c.json({}, 400); } });
      app.get('/accepted', (c) => { const r = z.string().safeParse(c.req.query('a')); if (!r.success) return c.json([]); return c.json([1]); });
      app.get('/caught', (c) => { let n = 1; try { n = z.coerce.number().parse(c.req.query('n')); } catch { n = 1; } return c.json(n); });
      app.get('/caught-helper', (c) => { let n = 1; try { n = id(c); } catch { n = 1; } return c.json(n); });
      app.get('/caught-fails', (c) => { try { return c.json(id(c)); } catch { return c.json({}, 400); } });
      app.get('/whole', (c) => c.json(List.parse(c.req.query())));
      app.get('/whole-safe', (c) => { const r = List.safeParse(c.req.query()); return c.json(r.success ? r.data : null); });
      app.get('/object', (c) => c.json(List.parse({ page: c.req.query('page'), q: c.req.query('search') })));
      app.get('/destructured', (c) => { const { a, b: other } = c.req.query(); return c.json([z.string().parse(a), z.string().parse(other)]); });
      app.get('/multi', (c) => c.json(z.array(z.string()).parse(c.req.queries('ids'))));
      app.get('/default-name', (c) => c.json(id(c)));
      app.get('/loop', (c) => c.json(loop(c)));
      app.get('/middleware', tenant, (c) => { z.string().parse(c.req.header('x-tenant')); return c.json(1); });
      app.get('/optional/:id?', (c) => c.json(z.string().uuid().optional().parse(c.req.param('id'))));`,
  });
  const get = (path: string) => doc.paths[path]!.get as any;

  it('reads the error of a failed safeParse like a missing success', () => {
    expect(params(get('/error'))).toEqual([['a', 'query', true]]);
    expect(params(get('/error-destructured'))).toEqual([['a', 'query', true]]);
    expect(params(get('/else'))).toEqual([['a', 'query', true]]);
  });

  it('is optional when the failure is accepted or caught', () => {
    expect(params(get('/accepted'))).toEqual([['a', 'query', false]]);
    expect(params(get('/caught'))).toEqual([['n', 'query', false]]);
    expect(params(get('/caught-helper'))).toEqual([['campusId', 'query', false]]);
    expect(params(get('/caught-fails'))).toEqual([['campusId', 'query', true]]);
  });

  it('documents every field when the whole query, or an object built from it, is parsed', () => {
    expect(params(get('/whole'))).toEqual([['page', 'query', false], ['q', 'query', true]]);
    expect(schemaOf(get('/whole'), 'page')).toEqual({ type: 'number', default: 1 });
    expect(params(get('/whole-safe'))).toEqual([['page', 'query', false], ['q', 'query', false]]);
    expect(params(get('/object'))).toEqual([['page', 'query', false], ['search', 'query', true]]);
    expect(params(get('/destructured'))).toEqual([['a', 'query', true], ['b', 'query', true]]);
  });

  it('reads repeated values, default parameter names, recursive helpers, middleware and optional path parameters', () => {
    expect(schemaOf(get('/multi'), 'ids')).toEqual({ type: 'array', items: { type: 'string' } });
    expect(params(get('/default-name'))).toEqual([['campusId', 'query', true]]);
    expect(params(get('/loop'))).toEqual([['r', 'query', true]]);
    expect(params(get('/middleware'))).toEqual([['X-Tenant', 'header', true]]);
    expect(params(get('/optional'))).toEqual([]);
    expect(schemaOf(get('/optional/{id}'), 'id')).toEqual({ type: 'string', format: 'uuid' });
  });
});

describe('form edge cases', () => {
  const { doc, result } = scan({
    'app.ts': `${HEADER}
      import { HTTPException } from 'hono/http-exception';
      const save = async (f: File) => f.name;
      const Title = z.object({ title: z.string() });
      const Upload = z.object({ file: z.instanceof(File), title: z.string() });
      const app = new Hono();
      app.post('/all', async (c) => { const form = await c.req.formData(); const files = form.getAll('files') as File[]; return c.json(files.map((f) => f.name)); });
      app.post('/cast', async (c) => { const form = await c.req.formData(); const file = form.get('file') as File | null; if (!file) return c.json({}, 400); return c.json(file.name); });
      app.post('/inline', async (c) => { const form = await c.req.formData(); return c.json(await save(form.get('file') as File)); });
      app.post('/renamed', async (c) => { const { file: upload } = await c.req.parseBody(); if (!(upload instanceof File)) throw new HTTPException(400); return c.json(upload.name); });
      app.post('/schema', async (c) => c.json(Upload.parse(Object.fromEntries(await c.req.formData())).title));
      app.post('/spread', async (c) => { const body = await c.req.parseBody(); return c.json(Title.parse({ ...body })); });
      app.post('/mixed', async (c) => { const body = await c.req.parseBody(); const file = body.file; if (!(file instanceof File)) throw new HTTPException(400); return c.json([Title.parse(body), file.size]); });
      app.post('/validator', zValidator('form', Title), async (c) => { const form = await c.req.formData(); return c.json([...form.keys()]); });
      app.post('/json', async (c) => c.json(Title.parse(await c.req.json())));
      /** @file Users routes */
      app.get('/overview', (c) => c.json(1));
      /** @file Users routes */
      app.post('/overview', (c) => c.json(1));
      /** @formFile avatar */
      app.get('/get-file', (c) => c.json(1));
      /** @formFile avatar */
      app.post('/file-and-validator', zValidator('form', Title), (c) => c.json(1));
      /** @body {Title} */
      app.post('/validated', zValidator('json', Title), (c) => c.json(1));`,
  });
  const form = (path: string) => (doc.paths[path]!.post as any).requestBody?.content['multipart/form-data']?.schema;
  const one = (required: boolean) => ({ type: 'object', properties: { file: FILE }, ...(required ? { required: ['file'] } : {}) });

  it('reads files in the usual ways', () => {
    expect(form('/all')).toEqual({ type: 'object', properties: { files: { type: 'array', items: FILE } } });
    expect(form('/cast')).toEqual(one(true));
    expect(form('/inline')).toEqual(one(false));
    expect(form('/renamed')).toEqual(one(true));
    expect(form('/mixed')).toEqual({ type: 'object', properties: { title: { type: 'string' }, file: FILE }, required: ['title', 'file'] });
  });

  it('reads the schema a form or a JSON body is parsed with; a validator wins', () => {
    expect(form('/schema')).toEqual({ $ref: '#/components/schemas/Upload' });
    expect(form('/spread')).toEqual({ $ref: '#/components/schemas/Title' });
    expect(form('/validator')).toEqual({ $ref: '#/components/schemas/Title' });
    expect((doc.paths['/json']!.post as any).requestBody.content['application/json'].schema).toEqual({ $ref: '#/components/schemas/Title' });
  });

  it('leaves @file alone: it is the standard tag for a file overview', () => {
    expect(doc.paths['/overview']!.get!.requestBody).toBeUndefined();
    expect(doc.paths['/overview']!.post!.requestBody).toBeUndefined();
  });

  it('never gives a GET route a body', () => {
    expect(doc.paths['/get-file']!.get!.requestBody).toBeUndefined();
    expect(result.diagnostics!.filter(d => d.level === 'info' && d.message.includes('@formFile were ignored'))).toHaveLength(1);
  });

  it('adds @formFile to the fields of a form validator, and keeps the validator 400', () => {
    expect(form('/file-and-validator')).toEqual({ type: 'object', properties: { title: { type: 'string' }, avatar: FILE }, required: ['title', 'avatar'] });
    expect(Object.keys(doc.paths['/validated']!.post!.responses).sort()).toEqual(['200', '400']);
  });
});

describe('response edge cases', () => {
  const { doc } = scan({
    'app.ts': `${HEADER}
      import type { Context } from 'hono';
      import type { ContentfulStatusCode } from 'hono/utils/http-status';
      interface Tree { at: Date; kids: Tree[] }
      class Money { constructor(private n: number) {} toJSON() { return String(this.n); } }
      const ok = <T>(c: Context, data: T) => c.json({ data }, 200);
      const upstream = (c: Context, s: ContentfulStatusCode | null) => c.json({ s });
      const either = (c: Context, x: boolean) => x ? c.body('a', 200, { 'Content-Type': 'text/csv' }) : c.json({ at: new Date() }, 200);
      const HEADERS = { 'Content-Type': 'text/csv' } as const;
      const val = <T>() => null as unknown as T;
      const app = new Hono();
      app.get('/tree', (c) => ok(c, val<Tree>()));
      app.get('/money', (c) => ok(c, new Money(1)));
      app.get('/loose', (c) => ok(c, val<{ a?: Date; l: unknown[]; r: Record<string, unknown> }>()));
      app.get('/status', (c) => upstream(c, 200));
      app.get('/either', (c) => either(c, true));
      app.get('/const', (c) => c.body('a', 200, HEADERS));
      app.get('/computed', (c) => c.body('a', 200, { 'Content-Type': String(Math.random()) }));
      app.get('/new-response', (c) => c.newResponse('a', 200, { 'Content-Type': 'text/csv' }));
      app.get('/new-response-plain', (c) => c.newResponse('a', 200));`,
  });
  const content = (path: string) => (doc.paths[path]!.get as any).responses['200'].content;
  const props = (path: string) => content(path)['application/json'].schema.properties;
  const DATE = { type: 'string', format: 'date-time' };

  it('keeps types exact through a helper', () => {
    expect(props('/tree').data.properties).toEqual({ at: DATE, kids: { type: 'array', items: { type: 'object' } } });
    expect(props('/money').data).toEqual({ type: 'string' });
    expect(props('/loose').data).toEqual({
      type: 'object',
      properties: { a: DATE, l: { type: 'array', items: {} }, r: { type: 'object', additionalProperties: {} } },
      required: ['l', 'r'],
    });
    expect(props('/status').s).toEqual({ type: 'integer', nullable: true });
  });

  it('reads content types from constants, mixed helpers and c.newResponse()', () => {
    const csv = { schema: { type: 'string' } };
    expect(content('/const')).toEqual({ 'text/csv': csv });
    expect(content('/new-response')).toEqual({ 'text/csv': csv });
    expect(content('/new-response-plain')).toBeUndefined();
    expect(content('/either')['text/csv']).toEqual(csv);
    expect(content('/either')['application/json'].schema.properties).toEqual({ at: DATE });
    expect(content('/computed')).toEqual({ 'application/octet-stream': { schema: FILE } });
  });
});

describe('fields added conditionally', () => {
  const { doc, result } = scan({
    'app.ts': `${HEADER}
      const known = (admin: boolean) => ({ a: z.string(), ...(admin ? { b: z.string() } : { c: z.string() }) });
      const and = (admin: boolean) => ({ a: z.string(), ...(admin && { b: z.string() }) });
      const negated = (admin: boolean) => ({ ...(!admin ? { b: z.string() } : {}) });
      const byMode = (mode: 'admin' | 'user') => ({ ...(mode === 'admin' ? { b: z.string() } : undefined) });
      const flag = process.env.FLAG === 'true';
      const nested = () => ({ ...(flag ? { b: z.string() } : {}) });
      const v = <T extends z.ZodTypeAny>(schema: T) => zValidator('query', schema);
      const app = new Hono();
      app.get('/true', v(z.object({ ...known(true) })), (c) => c.text(''));
      app.get('/false', v(z.object({ ...known(false) })), (c) => c.text(''));
      app.get('/and', v(z.object({ ...and(true) })), (c) => c.text(''));
      app.get('/and-false', v(z.object({ ...and(false) })), (c) => c.text(''));
      app.get('/negated', v(z.object({ ...negated(false) })), (c) => c.text(''));
      app.get('/mode', v(z.object({ ...byMode('admin') })), (c) => c.text(''));
      app.get('/unknown', v(z.object({ a: z.string(), ...(flag ? { b: z.string() } : {}) })), (c) => c.text(''));
      app.get('/unknown-and', v(z.object({ a: z.string(), ...(flag && { b: z.string() }) })), (c) => c.text(''));
      app.get('/unknown-nested', v(z.object({ ...nested() })), (c) => c.text(''));
      app.get('/both', v(z.object({ ...(flag ? { a: z.string(), b: z.number() } : { a: z.string(), b: z.string() }) })), (c) => c.text(''));
      app.get('/override', v(z.object({ a: z.string(), ...(flag ? { a: z.number() } : {}) })), (c) => c.text(''));
      app.get('/definite', v(z.object({ ...(flag ? { a: z.number() } : {}), a: z.string() })), (c) => c.text(''));
      app.get('/optional-override', v(z.object({ a: z.string(), ...{ a: z.string().optional() } })), (c) => c.text(''));`,
  });
  const get = (path: string) => doc.paths[path]!.get as any;
  const fields = (path: string) => params(get(path)).map(([name, , required]: any) => (required ? name : `${name}?`));

  it('uses the branch that applies when the condition is known', () => {
    expect(fields('/true')).toEqual(['a', 'b']);
    expect(fields('/false')).toEqual(['a', 'c']);
    expect(fields('/and')).toEqual(['a', 'b']);
    expect(fields('/and-false')).toEqual(['a']);
    expect(fields('/negated')).toEqual(['b']);
    expect(fields('/mode')).toEqual(['b']);
  });

  it('documents the fields as optional when it is not', () => {
    expect(fields('/unknown')).toEqual(['a', 'b?']);
    expect(fields('/unknown-and')).toEqual(['a', 'b?']);
    expect(fields('/unknown-nested')).toEqual(['b?']);
  });

  it('combines a field that both branches, or an earlier field, define', () => {
    const either = { anyOf: [{ type: 'number' }, { type: 'string' }] };
    expect(fields('/both')).toEqual(['a', 'b']);
    expect(schemaOf(get('/both'), 'a')).toEqual({ type: 'string' });
    expect(schemaOf(get('/both'), 'b')).toEqual(either);
    expect(fields('/override')).toEqual(['a']);
    expect(schemaOf(get('/override'), 'a')).toEqual({ anyOf: [{ type: 'string' }, { type: 'number' }] });
    expect(fields('/definite')).toEqual(['a']);
    expect(schemaOf(get('/definite'), 'a')).toEqual({ type: 'string' });
    expect(fields('/optional-override')).toEqual(['a?']);
  });

  it('reports nothing', () => {
    expect(result.diagnostics!.filter(d => d.level === 'warning')).toEqual([]);
  });
});

describe('new Response()', () => {
  const { doc } = scan({
    'app.ts': `${HEADER}
      import type { Context } from 'hono';
      const user = { id: 1, at: new Date() };
      const helper = (c: Context, found: boolean) => {
        if (!found) return c.json({ message: 'no' }, 404);
        return new Response('a,b', { headers: { 'Content-Type': 'text/csv' } });
      };
      const guard = async (c: Context, next: () => Promise<void>) => { if (!c.req.header('x')) return new Response('no', { status: 403 }); await next(); };
      const app = new Hono();
      app.get('/csv', () => new Response('a,b', { headers: { 'Content-Type': 'text/csv; charset=utf-8' } }));
      app.get('/status', () => new Response('gone', { status: 410 }));
      app.get('/headers', () => new Response('a', { status: 200, headers: new Headers({ 'content-type': 'text/csv' }) }));
      app.get('/variable', () => { const res = new Response('a', { headers: { 'Content-Type': 'text/csv' } }); return res; });
      app.get('/either', (c) => c.req.query('x') ? new Response('a', { status: 202 }) : c.json({ ok: true }));
      app.get('/empty', () => new Response(null, { status: 204 }));
      app.get('/json', () => new Response(JSON.stringify(user), { headers: { 'Content-Type': 'application/json' } }));
      app.get('/static-json', () => Response.json(user, { status: 201 }));
      app.get('/helper', (c) => helper(c, true));
      app.get('/guard', guard, (c) => c.json({ ok: true }));
      app.get('/proxy', async () => { const res = await fetch('https://example.com'); return new Response(res.body, res); });
      app.get('/bytes', () => new Response(new ArrayBuffer(1)));
      app.get('/not-returned', (c) => { const other = new Response('x', { status: 418 }); return c.json({ ok: other.ok }); });
      app.get('/callback', (c) => { const make = () => { return new Response('x', { status: 418 }); }; return c.json({ n: make.length }); });`,
  });
  const responses = (path: string) => (doc.paths[path]!.get as any).responses;
  const TEXT = { schema: { type: 'string' } };
  const USER = { schema: { type: 'object', properties: { id: { type: 'number' }, at: { type: 'string', format: 'date-time' } }, required: ['id', 'at'] } };

  it('documents the status and content type', () => {
    for (const path of ['/csv', '/headers', '/variable']) expect(responses(path)['200'].content, path).toEqual({ 'text/csv': TEXT });
    expect(Object.keys(responses('/status'))).toEqual(['410']);
    expect(responses('/status')['410'].content).toEqual({ 'text/plain': TEXT });
    expect(Object.keys(responses('/empty'))).toEqual(['204']);
    expect(responses('/empty')['204'].content).toBeUndefined();
    expect(responses('/bytes')['200'].content).toEqual({ 'application/octet-stream': { schema: FILE } });
  });

  it('documents the data of a JSON response', () => {
    expect(responses('/json')['200'].content).toEqual({ 'application/json': USER });
    expect(Object.keys(responses('/static-json'))).toEqual(['201']);
    expect(responses('/static-json')['201'].content).toEqual({ 'application/json': USER });
  });

  it('works next to c.json(), in helpers and in middleware', () => {
    expect(Object.keys(responses('/either'))).toEqual(['200', '202']);
    expect(Object.keys(responses('/helper'))).toEqual(['200', '404']);
    expect(responses('/helper')['200'].content).toEqual({ 'text/csv': TEXT });
    expect(Object.keys(responses('/guard'))).toEqual(['200', '403']);
  });

  it('does not guess about a proxied response, or one that is not returned', () => {
    expect(responses('/proxy')).toEqual({ '200': { description: 'OK' } });
    expect(Object.keys(responses('/not-returned'))).toEqual(['200']);
    expect(Object.keys(responses('/callback'))).toEqual(['200']);
  });
});
