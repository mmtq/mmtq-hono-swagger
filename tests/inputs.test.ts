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
