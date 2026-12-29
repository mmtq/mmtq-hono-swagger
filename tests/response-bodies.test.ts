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
