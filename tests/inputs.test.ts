import { describe, it, expect } from 'vitest';
import { scan, HEADER } from './helpers';

const byName = (op: any) => Object.fromEntries((op.parameters ?? []).map((p: any) => [p.name, p]));
const ERRORS = `
  export class AppError extends Error { constructor(public status: 400 | 404 | 413, message: string) { super(message); } }`;

describe('inputs read from the context and checked with Zod', () => {
  const { doc, result } = scan({
    'src/errors.ts': ERRORS,
    'src/lib/params.ts': `
      import type { Context } from 'hono';
      import { z } from 'zod';
      import { AppError } from '../errors';
      const positive = z.coerce.number().int().positive();
      export const parseCampusId = (c: Context) => {
        const parsed = z.coerce.number().int().positive().safeParse(c.req.query('campusId'));
        if (!parsed.success) throw new AppError(400, 'Invalid campusId');
        return parsed.data;
      };
      export const viaAnother = (c: Context) => parseCampusId(c);
      export const orElse = (c: Context) => {
        const parsed = positive.safeParse(c.req.query('size'));
        return parsed.success ? parsed.data : 20;
      };
      export const early = (c: Context) => {
        const { success, data } = positive.safeParse(c.req.query('early'));
        if (success) return data;
        throw new AppError(400, 'bad');
      };
      export const queryParam = <T>(c: Context, name: string, schema: z.ZodType<T>) => {
        const raw = c.req.query(name);
        return schema.parse(raw);
      };`,
    'src/app.ts': `${HEADER}
      import { AppError } from './errors';
      import { parseCampusId, viaAnother, orElse, early, queryParam } from './lib/params';
      const app = new Hono();
      app.onError((err, c) => err instanceof AppError ? c.json({ message: err.message }, err.status) : c.json({ message: 'x' }, 500));
      app.get('/helper', (c) => c.json({ id: parseCampusId(c) }));
      app.get('/nested', (c) => c.json({ id: viaAnother(c) }));
      app.get('/fallback', (c) => c.json({ size: orElse(c) }));
      app.get('/early', (c) => c.json({ v: early(c) }));
      app.get('/generic', (c) => c.json({
        a: queryParam(c, 'from', z.iso.date()), b: queryParam(c, 'to', z.iso.date().optional()),
      }));
      app.get('/inline/:id', (c) => {
        const id = z.string().uuid().parse(c.req.param('id'));
        const trace = z.string().min(8).optional().parse(c.req.header('x-trace'));
        const page = z.coerce.number().parse(c.req.query('page') ?? '1');
        const res = z.enum(['a', 'b']).safeParse(c.req.query('mode'));
        if (!res.success) return c.json({ message: 'mode' }, 400);
        return c.json({ id, trace, page });
      });
      app.get('/mixed', zValidator('query', z.object({ campusId: z.string().max(3).optional() })), (c) => c.json({ id: parseCampusId(c) }));
      app.get('/two', zValidator('query', z.object({ a: z.string() })), zValidator('query', z.object({ b: z.string().optional() })), (c) => c.text(''));
      app.get('/unrelated', (c) => {
        const x = c.req.query('bare');
        const other = { req: { query: (n: string) => n } };
        return c.json({ x, j: JSON.parse('{}'), y: z.string().parse(other.req.query('nope')) });
      });
      export default app;`,
  }, { entry: 'src/app.ts' });
  const op = (path: string) => (doc.paths[path] as any).get;

  it('documents a query parameter read and validated by a helper', () => {
    const expected = { name: 'campusId', in: 'query', required: true, schema: { type: 'integer', minimum: 0, exclusiveMinimum: true } };
    expect(op('/helper').parameters).toEqual([expected]);
    expect(op('/nested').parameters).toEqual([expected]);
  });

  it('is required only when a failed check ends the request', () => {
    expect(byName(op('/fallback')).size.required).toBe(false);
    expect(byName(op('/early')).early.required).toBe(true);
  });

  it('uses the name and schema a generic helper is called with', () => {
    expect(op('/generic').parameters).toEqual([
      { name: 'from', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
      { name: 'to', in: 'query', required: false, schema: { type: 'string', format: 'date' } },
    ]);
  });

  it('documents path, header and query inputs checked inside the handler', () => {
    const p = byName(op('/inline/{id}'));
    expect(p.id).toEqual({ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } });
    expect(p['x-trace']).toEqual({ name: 'x-trace', in: 'header', required: false, schema: { type: 'string', minLength: 8 } });
    expect(p.page).toMatchObject({ in: 'query', required: false, schema: { type: 'number' } });
    expect(p.mode).toMatchObject({ in: 'query', required: true, schema: { type: 'string', enum: ['a', 'b'] } });
  });

  it('does not add the zValidator 400: the app answers the failure itself', () => {
    expect(op('/generic').responses['400']).toBeUndefined();
    expect(op('/helper').responses['400'].content['application/json'].schema.properties).toEqual({ message: { type: 'string' } });
  });

  it('lets a validator win over the helper, and merges two validators of the same target', () => {
    expect(op('/mixed').parameters).toEqual([{ name: 'campusId', in: 'query', required: false, schema: { type: 'string', maxLength: 3 } }]);
    expect(op('/two').parameters.map((p: any) => [p.name, p.required])).toEqual([['a', true], ['b', false]]);
  });

  it('ignores unchecked reads and look-alikes', () => {
    expect(op('/unrelated').parameters).toBeUndefined();
    expect(result.diagnostics!.filter(d => d.level === 'warning')).toEqual([]);
  });
});

describe('form bodies read by the handler or its helpers', () => {
  const { doc, result } = scan({
    'src/errors.ts': ERRORS,
    'src/lib/upload.ts': `
      import type { Context } from 'hono';
      import { AppError } from '../errors';
      const readForm = async (c: Context) => {
        try { return await c.req.formData(); } catch { throw new AppError(400, 'Not a form'); }
      };
      export const readCsvUpload = async (c: Context, columns: readonly string[]) => {
        const form = await readForm(c);
        const file = form.get('file');
        if (!(file instanceof File)) throw new AppError(400, 'file is required');
        if (file.size > 1000) throw new AppError(413, 'too large');
        const fields: Record<string, unknown> = {};
        form.forEach((value, key) => { if (key !== 'file') fields[key] = value; });
        const rows = (await file.text()).split('\\n').map((r) => r.split(','));
        return { fields, rows };
      };`,
    'src/app.ts': `${HEADER}
      import { readCsvUpload } from './lib/upload';
      const importSchema = z.object({ campusId: z.coerce.number().int(), dryRun: z.stringbool().default(false) });
      const rowsSchema = z.array(z.array(z.string()));
      const app = new Hono();
      app.post('/import', async (c) => {
        const { fields, rows } = await readCsvUpload(c, ['a', 'b']);
        const options = importSchema.parse(fields);
        rowsSchema.parse(rows);
        return c.json({ n: rows.length, options });
      });
      app.post('/avatar', async (c) => {
        const body = await c.req.parseBody();
        const avatar = body['avatar'];
        if (avatar instanceof File) await avatar.arrayBuffer();
        return c.json({ ok: true });
      });
      app.post('/plain', async (c) => {
        const input = z.object({ title: z.string() }).parse(await c.req.parseBody());
        return c.json(input);
      });
      app.post('/entries', async (c) => {
        const form = await c.req.formData();
        const input = z.object({ title: z.string() }).parse(Object.fromEntries(form));
        return c.json(input);
      });
      app.post('/only-checked', async (c) => {
        const form = await c.req.formData();
        const doc = form.get('doc');
        const note = form.get('note');
        if (!(doc instanceof File)) return c.json({ message: 'doc' }, 400);
        return c.json({ note });
      });
      app.post('/typeof', async (c) => {
        const { photo } = await c.req.parseBody();
        if (!photo || typeof photo === 'string' || Array.isArray(photo)) return c.json({ message: 'photo' }, 400);
        return c.json({ size: photo.size });
      });
      app.post('/outgoing', async (c) => {
        const form = new FormData();
        form.set('file', new File([], 'x'));
        const file = form.get('file');
        return c.json({ ok: file instanceof File });
      });
      app.post('/unknown', async (c) => { const form = await c.req.formData(); return c.json({ n: [...form.keys()].length }); });
      export default app;`,
  }, { entry: 'src/app.ts' });
  const body = (path: string) => (doc.paths[path] as any).post.requestBody;

  it('documents the file and the fields of an upload read through helpers', () => {
    expect(body('/import')).toEqual({
      required: true,
      content: {
        'multipart/form-data': {
          schema: {
            type: 'object',
            properties: {
              campusId: { type: 'integer' },
              dryRun: { type: 'boolean', default: false },
              file: { type: 'string', format: 'binary' },
            },
            required: ['campusId', 'file'],
          },
        },
      },
    });
  });

  it('documents a file read from parseBody(), optional when a missing one is accepted', () => {
    expect(body('/avatar').content).toEqual({
      'multipart/form-data': { schema: { type: 'object', properties: { avatar: { type: 'string', format: 'binary' } } } },
    });
  });

  it('recognizes a file from the check alone, and a required one from a rejected check', () => {
    const file = (name: string) => ({ type: 'object', properties: { [name]: { type: 'string', format: 'binary' } }, required: [name] });
    expect(body('/only-checked').content).toEqual({ 'multipart/form-data': { schema: file('doc') } });
    expect(body('/typeof').content).toEqual({ 'multipart/form-data': { schema: file('photo') } });
  });

  it('ignores a form the handler builds itself', () => {
    expect(body('/outgoing')).toBeUndefined();
  });

  it('documents fields parsed from the whole form', () => {
    const schema = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] };
    for (const path of ['/plain', '/entries']) {
      expect(body(path).content).toEqual({ 'multipart/form-data': { schema }, 'application/x-www-form-urlencoded': { schema } });
    }
  });

  it('says so when the fields of a form cannot be seen', () => {
    expect(body('/unknown').content['multipart/form-data'].schema).toEqual({ type: 'object' });
    expect(result.diagnostics!.filter(d => /@body/.test(d.message))).toHaveLength(1);
  });

  it('adds no generic 400', () => {
    expect((doc.paths['/plain'] as any).post.responses['400']).toBeUndefined();
  });
});

describe('@body and @formFile', () => {
  const { doc, result } = scan({
    'app.ts': `${HEADER}
      const Import = z.object({ campusId: z.number() });
      const app = new Hono();
      /**
       * Import
       * @body multipart/form-data {Import}
       * @formFile file The CSV to import
       * @formFile [logo]
       */
      app.post('/import', async (c) => c.json({ raw: (await c.req.raw.arrayBuffer()).byteLength }));
      /** @body {Import} The options */
      app.post('/json', zValidator('json', z.object({ other: z.string() })), (c) => c.json({ ok: true }));
      /** @formFile scan */
      app.post('/file-only', (c) => c.json({ ok: true }));
      /** @body text/csv */
      app.post('/csv', (c) => c.json({ ok: true }));
      /** @body {Missing} */
      app.post('/missing', (c) => c.json({ ok: true }));
      /** @body */
      app.post('/invalid', (c) => c.json({ ok: true }));`,
  });
  const body = (path: string) => (doc.paths[path] as any).post.requestBody;

  it('documents an upload the generator cannot see', () => {
    expect(body('/import')).toEqual({
      required: true,
      content: {
        'multipart/form-data': {
          schema: {
            type: 'object',
            properties: {
              campusId: { type: 'number' },
              file: { type: 'string', format: 'binary', description: 'The CSV to import' },
              logo: { type: 'string', format: 'binary' },
            },
            required: ['campusId', 'file'],
          },
        },
      },
    });
    expect(Object.keys(body('/file-only').content)).toEqual(['multipart/form-data']);
  });

  it('defaults to JSON and overrides what was inferred', () => {
    expect(body('/json')).toEqual({ required: true, description: 'The options', content: { 'application/json': { schema: { $ref: '#/components/schemas/Import' } } } });
    expect(body('/csv').content).toEqual({ 'text/csv': { schema: { type: 'string' } } });
  });

  it('reports a schema that does not exist and an empty tag', () => {
    const messages = result.diagnostics!.map(d => d.message);
    expect(messages.some(m => m.includes('@body schema "Missing"'))).toBe(true);
    expect(messages.some(m => m.startsWith('Invalid @body'))).toBe(true);
    expect(body('/missing')).toBeUndefined();
    expect(body('/invalid')).toBeUndefined();
  });
});

describe('where the values of a parsed object come from', () => {
  const { doc, result } = scan({
    'src/app.ts': `${HEADER}
      import type { Context } from 'hono';
      const Q = z.object({ id: z.string(), userId: z.string(), page: z.string() });
      const F = z.object({ title: z.string() });
      const session = { userId: 'x' };
      const app = new Hono();
      app.get('/spread/:id', (c) => c.json(Q.parse({ ...c.req.query(), id: c.req.param('id'), userId: session.userId })));
      app.get('/defaults', (c) => c.json(Q.parse({ page: '1', ...c.req.query() })));
      app.post('/spread-body/:id', async (c) => {
        const body = await c.req.parseBody();
        return c.json(Q.parse({ ...body, id: c.req.param('id'), userId: session.userId }));
      });
      app.post('/rest', async (c) => {
        const { file, ...fields } = await c.req.parseBody();
        if (!(file instanceof File)) return c.json({ message: 'file' }, 400);
        return c.json(F.extend({ file: z.string().optional() }).parse(fields));
      });
      app.get('/rest', (c) => {
        const { page, ...rest } = c.req.query();
        return c.json({ page, rest: Q.parse(rest) });
      });
      app.post('/accepted', async (c) => {
        const r = F.safeParse(await c.req.parseBody());
        return c.json({ v: r.success ? 1 : 2 });
      });
      app.post('/entries', async (c) => {
        const form = await c.req.formData();
        return c.json(F.parse(Object.fromEntries(form.entries())));
      });

      const sortParam = (c: Context, keys: [string, ...string[]]) => z.enum(keys).optional().parse(c.req.query('sort'));
      const limitParam = (c: Context, { max = 100 }: { max?: number } = {}) => z.coerce.number().max(max).parse(c.req.query('limit'));
      const small = (c: Context, max: number) => limitParam(c, { max });
      app.get('/sort', (c) => c.json({ s: sortParam(c, ['a', 'b']), l: limitParam(c) }));
      app.get('/limit', (c) => c.json({ l: small(c, 50) }));
      app.get('/other-sort', (c) => c.json({ s: sortParam(c, ['z']) }));
      export default app;`,
  }, { entry: 'src/app.ts' });
  const params = (path: string) => byName((doc.paths[path] as any).get);
  const form = (path: string) => (doc.paths[path] as any).post.requestBody.content['multipart/form-data'].schema;
  const string = { type: 'string' };

  it('leaves out the fields an object sets itself after a spread', () => {
    expect(Object.keys(params('/spread/{id}')).sort()).toEqual(['id', 'page']);
    expect(params('/spread/{id}').id.in).toBe('path');
    expect(params('/spread/{id}').page.required).toBe(true);
    expect(form('/spread-body/{id}')).toEqual({ type: 'object', properties: { page: string }, required: ['page'] });
  });

  it('makes a field with a default before the spread optional', () => {
    const p = params('/defaults');
    expect([p.id.required, p.userId.required, p.page.required]).toEqual([true, true, false]);
  });

  it('reads the fields of a rest variable, without the ones named next to it', () => {
    expect(form('/rest')).toEqual({
      type: 'object', properties: { title: string, file: { type: 'string', format: 'binary' } }, required: ['title', 'file'],
    });
    expect(Object.keys(params('/rest'))).toEqual(['id', 'userId']);
  });

  it('requires no form field when a failed check is accepted', () => {
    expect(form('/accepted')).toEqual({ type: 'object', properties: { title: string } });
  });

  it('reads Object.fromEntries(form.entries())', () => {
    expect(form('/entries')).toEqual({ $ref: '#/components/schemas/F' });
  });

  it('uses the arguments of a helper in the schema it builds', () => {
    expect(params('/sort').sort).toMatchObject({ required: false, schema: { type: 'string', enum: ['a', 'b'] } });
    expect(params('/sort').limit.schema.maximum).toBe(100);
    expect(params('/limit').limit.schema.maximum).toBe(50);
    expect(params('/other-sort').sort.schema.enum).toEqual(['z']);
    expect(result.diagnostics!.filter(d => d.level === 'warning')).toEqual([]);
  });
});

describe('forms of the request and forms from elsewhere', () => {
  const { doc } = scan({
    'src/app.ts': `${HEADER}
      import type { Context } from 'hono';
      const app = new Hono();
      app.post('/fetched', async (c) => {
        const res = await fetch('http://x');
        const form = await res.formData();
        const doc = form.get('doc') as File;
        return c.json({ n: doc.size });
      });
      app.post('/assigned', async (c) => {
        let form: FormData;
        try { form = await c.req.formData(); } catch { return c.json({ message: 'form' }, 400); }
        const doc = form.get('doc') as File;
        return c.json({ n: doc.size });
      });
      app.post('/caught', async (c) => {
        const form = await c.req.formData().catch(() => null);
        if (!form) return c.json({ message: 'form' }, 400);
        const doc = form.get('doc') as File;
        return c.json({ n: doc.size });
      });
      app.post('/raw', async (c) => {
        const form = await c.req.raw.formData();
        const doc = form.get('doc') as File;
        return c.json({ n: doc.size });
      });
      app.post('/request', async (c) => {
        const { req } = c;
        const raw = c.req.raw;
        const form = await raw.clone().formData();
        const doc = form.get('doc') as File;
        return c.json({ n: doc.size, url: req.url });
      });
      const fileOf = (c: Context, form: FormData) => { const doc = form.get('doc') as File; return doc.size; };
      app.post('/passed', async (c) => c.json({ n: fileOf(c, await c.req.formData()) }));
      app.post('/passed-fetched', async (c) => c.json({ n: fileOf(c, await (await fetch('http://x')).formData()) }));
      export default app;`,
  }, { entry: 'src/app.ts' });
  const body = (path: string) => (doc.paths[path] as any).post.requestBody;

  it('ignores a form read from another service', () => {
    expect(body('/fetched')).toBeUndefined();
    expect(body('/passed-fetched')).toBeUndefined();
  });

  it('keeps the form of the request however it is read', () => {
    for (const path of ['/assigned', '/caught', '/raw', '/request', '/passed']) {
      expect(Object.keys(body(path)?.content['multipart/form-data'].schema.properties ?? {}), path).toEqual(['doc']);
    }
  });
});

describe('is a missing or bad value rejected?', () => {
  const required: Record<string, string> = {
    'status-before': `const r = z.string().safeParse(c.req.query('x')); if (!r.success) { c.status(400); return c.json({ e: 1 }); } return c.json({ v: r.data });`,
    'web-response': `const r = z.string().safeParse(c.req.query('x')); if (!r.success) return new Response('bad', { status: 400 }); return c.json({ v: r.data });`,
    'web-json': `const r = z.string().safeParse(c.req.query('x')); if (!r.success) return Response.json({ e: 1 }, { status: 422 }); return c.json({ v: r.data });`,
    direct: `if (!z.string().safeParse(c.req.query('x')).success) return c.json({ e: 1 }, 400); return c.json({ v: 1 });`,
    'direct-async': `if (!(await z.string().safeParseAsync(c.req.query('x'))).success) return c.json({ e: 1 }, 400); return c.json({ v: 1 });`,
    'direct-error': `if (z.string().safeParse(c.req.query('x')).error) return c.json({ e: 1 }, 400); return c.json({ v: 1 });`,
    ternary: `const r = z.string().safeParse(c.req.query('x')); return r.success ? c.json({ v: 1 }) : c.json({ e: 1 }, 400);`,
    'ternary-negated': `const { success } = z.string().safeParse(c.req.query('x')); return !success ? c.json({ e: 1 }, 400) : c.json({ v: 1 });`,
    'missing-rejected': `const raw = c.req.query('x'); if (!raw) return c.json({ e: 1 }, 400); return c.json({ v: z.string().parse(raw) });`,
    'present-or-rejected': `const raw = c.req.query('x'); if (raw) return c.json({ v: z.string().parse(raw) }); return c.json({ e: 1 }, 400);`,
    'other-condition': `if (c.req.query('other') === 'a') return c.json({ v: z.string().parse(c.req.query('x')) }); return c.json({ v: 2 });`,
    'helper-rejected': `const x = present(c); if (!x) return c.json({ e: 1 }, 400); return c.json({ x });`,
  };
  const optional: Record<string, string> = {
    'accepted-web': `const r = z.string().safeParse(c.req.query('x')); if (!r.success) return new Response('fine'); return c.json({ v: r.data });`,
    'accepted-ternary': `const r = z.string().safeParse(c.req.query('x')); return r.success ? c.json({ v: 1 }) : c.json({ v: 2 });`,
    'inner-ternary': `const r = z.string().safeParse(c.req.query('x')); const v = r.success ? 1 : 2; return c.json({ v });`,
    'if-present': `const raw = c.req.query('x'); let v; if (raw) v = z.string().parse(raw); return c.json({ v });`,
    'if-defined': `const raw = c.req.query('x'); let v; if (raw !== undefined) v = z.string().parse(raw); return c.json({ v });`,
    'ternary-present': `const raw = c.req.query('x'); const v = raw ? z.string().parse(raw) : undefined; return c.json({ v });`,
    'and-present': `const raw = c.req.query('x'); const v = raw && z.string().parse(raw); return c.json({ v });`,
    'read-twice': `const v = c.req.query('x') ? z.string().parse(c.req.query('x')) : null; return c.json({ v });`,
    'early-return': `const raw = c.req.query('x'); if (raw === undefined) return c.json({ v: null }); return c.json({ v: z.string().parse(raw) });`,
    'if-present-safe': `const raw = c.req.query('x'); if (raw) { const r = z.string().safeParse(raw); if (!r.success) return c.json({ e: 1 }, 400); } return c.json({ v: 1 });`,
    'helper-early': `return c.json({ x: present(c) });`,
    'helper-guarded': `return c.json({ x: c.req.query('x') ? always(c) : null });`,
  };
  const { doc } = scan({
    'src/app.ts': `${HEADER}
      import type { Context } from 'hono';
      const app = new Hono();
      const present = (c: Context) => { const raw = c.req.query('x'); if (!raw) return undefined; return z.string().parse(raw); };
      const always = (c: Context) => z.string().parse(c.req.query('x'));
      ${Object.entries({ ...required, ...optional }).map(([name, body]) => `app.get('/${name}', async (c) => { ${body} });`).join('\n')}
      export default app;`,
  }, { entry: 'src/app.ts' });
  const isRequired = (name: string) => byName((doc.paths[`/${name}`] as any).get).x?.required;

  it.each(Object.keys(required))('requires the input: %s', name => expect(isRequired(name)).toBe(true));
  it.each(Object.keys(optional))('does not require the input: %s', name => expect(isRequired(name)).toBe(false));
});

describe('is a form entry a file, and is it required?', () => {
  const bodies: Record<string, string> = {
    'direct-dot': `const body = await c.req.parseBody(); if (!(body.file instanceof File)) return c.json({ e: 1 }, 400); return c.json({ n: body.file.size });`,
    'direct-key': `const body = await c.req.parseBody(); if (!(body['file'] instanceof File)) return c.json({ e: 1 }, 400); return c.json({ n: body['file'].size });`,
    'direct-get': `const form = await c.req.formData(); if (!(form.get('file') instanceof File)) return c.json({ e: 1 }, 400); return c.json({ n: 1 });`,
    'size-check': `const form = await c.req.formData(); const file = form.get('file'); if (file instanceof File) { if (file.size > 9) return c.json({ e: 1 }, 413); return c.json({ n: 1 }); } return c.json({ e: 1 }, 400);`,
    'direct-optional': `const body = await c.req.parseBody(); if (body.file instanceof File) return c.json({ n: body.file.size }); return c.json({ n: 0 });`,
    'optional-checked': `const form = await c.req.formData(); const file = form.get('file'); if (file && !(file instanceof File)) return c.json({ e: 1 }, 400); return c.json({ n: file?.size });`,
    text: `const form = await c.req.formData(); const file = form.get('file'); if (!file || file instanceof File) return c.json({ e: 1 }, 400); return c.json({ file });`,
    'text-direct': `const body = await c.req.parseBody(); if (body.file instanceof File) return c.json({ e: 1 }, 400); return c.json({ file: body.file });`,
  };
  const { doc } = scan({
    'src/app.ts': `${HEADER}
      const app = new Hono();
      ${Object.entries(bodies).map(([name, body]) => `app.post('/${name}', async (c) => { ${body} });`).join('\n')}
      export default app;`,
  }, { entry: 'src/app.ts' });
  const schema = (name: string) => (doc.paths[`/${name}`] as any).post.requestBody.content['multipart/form-data'].schema;
  const file = { type: 'object', properties: { file: { type: 'string', format: 'binary' } } };

  it.each(['direct-dot', 'direct-key', 'direct-get', 'size-check'])('requires the file: %s', name => {
    expect(schema(name)).toEqual({ ...file, required: ['file'] });
  });
  it.each(['direct-optional', 'optional-checked'])('does not require the file: %s', name => expect(schema(name)).toEqual(file));
  it.each(['text', 'text-direct'])('documents no file for a field where files are rejected: %s', name => {
    expect(schema(name)).toEqual({ type: 'object' });
  });
});

describe('forms that differ between requests', () => {
  const bodies: Record<string, string> = {
    'early-return': `if (b.kind === 'a') return c.json(A.parse(b)); return c.json(B.parse(b));`,
    'if-else': `if (b.kind === 'a') { A.parse(b); } else { B.parse(b); } return c.json({});`,
    ternary: `return c.json(b.kind === 'a' ? A.parse(b) : B.parse(b));`,
    switch: `switch (b.kind) { case 'a': return c.json(A.parse(b)); default: return c.json(B.parse(b)); }`,
    addition: `const base = Base.parse(b); if (base.kind === 'a') A.parse(b); return c.json(base);`,
    together: `return c.json({ ...A.parse(b), ...Other.parse(b) });`,
    single: `if (!b.kind) return c.json({ e: 1 }, 400); return c.json(A.parse(b));`,
  };
  const { doc, result } = scan({
    'src/app.ts': `${HEADER}
      const A = z.object({ kind: z.literal('a'), a: z.string() });
      const B = z.object({ kind: z.literal('b'), b: z.string() });
      const Base = z.object({ kind: z.enum(['a', 'b']) });
      const Other = z.object({ other: z.string() });
      const app = new Hono();
      ${Object.entries(bodies).map(([name, body]) => `app.post('/${name}', async (c) => { const b = await c.req.parseBody(); ${body} });`).join('\n')}
      app.post('/json-or-form', async (c) => {
        const isJson = c.req.header('content-type') === 'application/json';
        const b = isJson ? await c.req.json() : await c.req.parseBody();
        return c.json(A.parse(b));
      });
      /** @body application/json {A} */
      app.post('/json-or-form-stated', async (c) => {
        const b = c.req.header('x') ? await c.req.json() : await c.req.parseBody();
        return c.json(A.parse(b));
      });
      export default app;`,
  }, { entry: 'src/app.ts' });
  const body = (path: string) => (doc.paths[path] as any).post.requestBody;
  const schema = (path: string) => body(path).content['multipart/form-data'].schema;
  const string = { type: 'string' };
  const kind = (value: string) => ({ type: 'string', enum: [value] });

  it.each(['early-return', 'if-else', 'ternary', 'switch'])('requires only what every alternative requires: %s', name => {
    expect(schema(`/${name}`)).toEqual({
      type: 'object',
      properties: { kind: { anyOf: [kind('a'), kind('b')] }, a: string, b: string },
      required: ['kind'],
    });
  });

  it('adds the fields of a schema that only applies to some requests as optional', () => {
    expect(schema('/addition')).toEqual({ type: 'object', properties: { kind: { type: 'string', enum: ['a', 'b'] }, a: string }, required: ['kind'] });
  });

  it('requires the fields of schemas that are applied together, and of a single schema', () => {
    expect(schema('/together').required).toEqual(['kind', 'a', 'other']);
    expect(schema('/single')).toEqual({ $ref: '#/components/schemas/A' });
  });

  it('does not document a form as the only body of a route that also reads JSON', () => {
    expect(body('/json-or-form')).toBeUndefined();
    expect(Object.keys(body('/json-or-form-stated').content)).toEqual(['application/json']);
    expect(result.diagnostics!.filter(d => /JSON body and a form/.test(d.message))).toHaveLength(1);
  });
});
