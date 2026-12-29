import { describe, it, expect } from 'vitest';
import { scan } from './helpers';

const LIB = `
  import type { Context } from 'hono';
  import type { ContentfulStatusCode } from 'hono/utils/http-status';
  export interface Envelope<T> { code: ContentfulStatusCode; message: string; data: T | null }
  export class AppError extends Error {
    constructor(public status: 400 | 404, message: string, public data: unknown = null) { super(message); }
  }
  interface Input<T> { code: ContentfulStatusCode; message: string; data?: T }
  export const ApiResponse = <T>(c: Context, i: Input<T>) =>
    c.json({ code: i.code, message: i.message, data: i.data ?? null }, i.code);
  export const ApiEnvelope = <T>(c: Context, i: Input<T>) =>
    c.json<Envelope<T>>({ code: i.code, message: i.message, data: i.data ?? null }, i.code);
  export const wrap = async <T>(c: Context, data: T) => c.json({ data }, 200);
  export const csv = (c: Context, text: string, name: string) =>
    c.body(text, 200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': \`attachment; filename="\${name}"\` });
  export const csvText = (c: Context, text: string) => c.text(text, 200, { 'content-type': 'text/csv' });`;

const { doc, result } = scan({
  'src/lib.ts': LIB,
  'src/app.ts': `
    import { Hono } from 'hono';
    import { pgTable, serial, timestamp, jsonb } from 'drizzle-orm/pg-core';
    import { ApiResponse, ApiEnvelope, AppError, wrap, csv, csvText } from './lib';
    const days = pgTable('days', { id: serial('id').primaryKey(), startsAt: timestamp('starts_at').notNull(), endsAt: timestamp('ends_at'), extra: jsonb('extra') });
    const row = null as unknown as typeof days.$inferSelect;
    const app = new Hono();
    app.onError((err, c) => err instanceof AppError
      ? ApiResponse(c, { code: err.status, message: err.message, data: err.data })
      : ApiResponse(c, { code: 500, message: 'Internal error' }));
    app.get('/one', (c) => ApiResponse(c, { code: 200, message: 'ok', data: row }));
    app.get('/many', (c) => ApiEnvelope(c, { code: 200, message: 'ok', data: [row] }));
    app.get('/async', async (c) => wrap(c, row));
    app.get('/fails', (c) => { throw new AppError(404, 'nope'); });
    app.get('/small', (c) => c.json({ code: 400 as 400 | 404, empty: {} }));
    app.get('/csv', (c) => csv(c, 'a,b', 'x.csv'));
    app.get('/csv-text', (c) => csvText(c, 'a,b'));
    app.get('/csv-direct', (c) => c.body('a,b', 200, { 'Content-Type': 'text/csv; charset=utf-8' }));
    app.get('/csv-init', (c) => c.body('a,b', { status: 200, headers: { 'Content-Type': 'text/csv' } }));
    app.get('/csv-header', (c) => { c.header('Content-Type', 'text/csv'); return c.body('a,b'); });
    app.get('/pdf', (c) => c.body(new ArrayBuffer(1), 200, { 'Content-Type': 'application/pdf' }));
    app.get('/bytes', (c) => c.body(new ArrayBuffer(1)));
    export default app;`,
}, { entry: 'src/app.ts' });
const content = (path: string, status = '200') => (doc.paths[path] as any).get.responses[status].content;
const schema = (path: string, status = '200') => content(path, status)['application/json'].schema;

const ROW = {
  type: 'object',
  properties: {
    id: { type: 'number' },
    startsAt: { type: 'string', format: 'date-time' },
    endsAt: { type: 'string', format: 'date-time', nullable: true },
    extra: {},
  },
  required: ['id', 'startsAt', 'endsAt', 'extra'],
};

describe('bodies sent through response helpers', () => {
  it('documents Date columns as date-time and unknown as any value', () => {
    expect(schema('/one').properties.data).toEqual({ ...ROW, nullable: true });
    expect(schema('/many').properties.data).toEqual({ type: 'array', items: ROW, nullable: true });
    expect(schema('/async').properties.data).toEqual(ROW);
  });

  it('documents a status-code property as an integer, not as every HTTP status', () => {
    expect(schema('/one').properties.code).toEqual({ type: 'integer' });
    expect(schema('/many').properties.code).toEqual({ type: 'integer' });
    expect(schema('/small').properties.code).toEqual({ type: 'number', enum: [400, 404] });
  });

  it('documents unknown data of an error class as an empty schema', () => {
    expect(Object.keys((doc.paths['/fails'] as any).get.responses)).toEqual(['404']);
    expect(schema('/fails', '404').properties).toEqual({ code: { type: 'integer' }, message: { type: 'string' }, data: {} });
  });

  it('keeps a literal empty object an object', () => {
    expect(schema('/small').properties.empty).toEqual({ type: 'object' });
  });
});

describe('content type of c.body() and c.text()', () => {
  it('is read from the headers, directly and in helpers', () => {
    for (const path of ['/csv', '/csv-text', '/csv-direct', '/csv-init', '/csv-header']) {
      expect(content(path), path).toEqual({ 'text/csv': { schema: { type: 'string' } } });
    }
  });

  it('keeps other bodies binary', () => {
    const binary = { schema: { type: 'string', format: 'binary' } };
    expect(content('/pdf')).toEqual({ 'application/pdf': binary });
    expect(content('/bytes')).toEqual({ 'application/octet-stream': binary });
  });

  it('reports nothing', () => {
    expect(result.diagnostics!.filter(d => d.level === 'warning')).toEqual([]);
  });
});

describe('several statuses, content types and text bodies', () => {
  const { doc } = scan({
    'src/app.ts': `
      import { Hono } from 'hono';
      import type { Context } from 'hono';
      const app = new Hono();
      const ok = Math.random() > 0.5;
      const mixed = (c: Context) => ok ? c.body('a', 200, { 'Content-Type': 'application/pdf' }) : c.text('no');
      const files = (c: Context) => ok ? c.body('a', 200, { 'Content-Type': 'application/pdf' }) : c.body('a', 200, { 'Content-Type': 'text/csv' });
      app.get('/web', () => new Response('x', { status: ok ? 200 : 404 }));
      app.get('/web-json', () => Response.json({ a: 1 }, { status: ok ? 200 : 404 }));
      app.get('/web-union', () => new Response(ok ? 'yes' : 'no'));
      app.get('/web-mixed', () => new Response(ok ? 'yes' : new Uint8Array(1)));
      app.get('/mixed', (c) => mixed(c));
      app.get('/files', (c) => files(c));
      app.get('/text-header', (c) => { c.header('Content-Type', 'text/csv'); return c.text('a,b'); });
      app.get('/text-init', (c) => c.text('a,b', { headers: { 'Content-Type': 'text/csv' } }));
      app.get('/text-third', (c) => c.text('a,b', 200, { 'Content-Type': 'text/csv' }));
      app.get('/html-header', (c) => { c.header('Content-Type', 'application/xhtml+xml'); return c.html('<p/>'); });
      type Dpi = 110 | 120 | 130 | 140 | 150 | 160 | 170 | 180 | 190 | 200 | 210;
      app.get('/dpi', (c) => c.json({ dpi: 110 as Dpi }));
      export default app;`,
  }, { entry: 'src/app.ts' });
  const responses = (path: string) => (doc.paths[path] as any).get.responses;
  const types = (path: string) => Object.keys(responses(path)['200'].content);

  it('documents every status of a web standard response', () => {
    for (const path of ['/web', '/web-json']) {
      expect(Object.keys(responses(path)), path).toEqual(['200', '404']);
      expect(responses(path)['404'].content, path).toEqual(responses(path)['200'].content);
    }
  });

  it('documents a union of strings as text, and a union with bytes as binary', () => {
    expect(types('/web-union')).toEqual(['text/plain']);
    expect(types('/web-mixed')).toEqual(['application/octet-stream']);
  });

  it('keeps the content type of each response of a helper', () => {
    expect(responses('/mixed')['200'].content).toEqual({
      'application/pdf': { schema: { type: 'string', format: 'binary' } },
      'text/plain': { schema: { type: 'string' } },
    });
    expect(types('/files').sort()).toEqual(['application/pdf', 'text/csv']);
  });

  it('only takes the third argument of c.text() and c.html(), like Hono', () => {
    expect(types('/text-header')).toEqual(['text/plain']);
    expect(types('/text-init')).toEqual(['text/plain']);
    expect(types('/text-third')).toEqual(['text/csv']);
    expect(types('/html-header')).toEqual(['text/html']);
  });

  it('keeps the values of a numeric union that are not HTTP statuses', () => {
    expect(responses('/dpi')['200'].content['application/json'].schema.properties.dpi.enum).toHaveLength(11);
  });
});
