import { describe, it, expect } from 'vitest';
import { scan, HEADER } from './helpers';

const byName = (op: any) => Object.fromEntries((op.parameters ?? []).map((p: any) => [p.name, p]));

describe('shape factories (functions that return the fields of a schema)', () => {
  const { doc, result } = scan({
    'src/lib/list.ts': `
      import { z } from 'zod';
      export const id = z.coerce.number().int().positive();
      export const listQueryFields = <const T extends readonly [string, ...string[]]>(sortKeys: T) => ({
        page: z.coerce.number().int().min(1).default(1),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        search: z.string().trim().min(1).max(255).optional(),
        sort: z.enum(sortKeys).optional(),
        order: z.enum(['asc', 'desc']).default('asc'),
      });
      export function limited(max: number, fallback = 10) {
        return { limit: z.number().max(max).default(fallback), kind: z.literal(max) };
      }`,
    'src/days/schema.ts': `
      import { z } from 'zod';
      import { id, listQueryFields, limited } from '../lib/list';
      const daySortKeys = ['date'] as const;
      export const listSchema = z.object({ ...listQueryFields(daySortKeys), sessionId: id.optional() });
      export const otherSchema = z.object({ ...listQueryFields(['name', 'age'] as const) });
      const stored = limited(50);
      export const storedSpread = z.object({ ...stored });
      export const storedArg = z.object(stored);
      export const extended = z.object({ a: z.string() }).extend(limited(5, 3));
      const wrap = <S extends z.ZodRawShape>(shape: S) => z.object({ ...shape, extra: z.string() });
      const wrapArg = <S extends z.ZodRawShape>(shape: S) => z.object(shape);
      export const wrapped = wrap({ q: z.string().max(9) });
      export const wrappedArg = wrapArg({ q: z.string().max(9) });
      const byKeys = (keys: readonly [string, ...string[]]) => z.object({ k: z.enum(keys) });
      const outer = (keys: readonly [string, ...string[]]) => byKeys(keys);
      export const nested = outer(['x', 'y']);`,
    'src/app.ts': `${HEADER}
      import * as s from './days/schema';
      const validate = <T extends z.ZodTypeAny>(target: 'query', schema: T) => zValidator(target, schema);
      const app = new Hono();
      app.get('/list', validate('query', s.listSchema), (c) => c.text(''));
      app.get('/other', validate('query', s.otherSchema), (c) => c.text(''));
      app.get('/stored-spread', validate('query', s.storedSpread), (c) => c.text(''));
      app.get('/stored-arg', validate('query', s.storedArg), (c) => c.text(''));
      app.get('/extended', validate('query', s.extended), (c) => c.text(''));
      app.get('/wrapped', validate('query', s.wrapped), (c) => c.text(''));
      app.get('/wrapped-arg', validate('query', s.wrappedArg), (c) => c.text(''));
      app.get('/nested', validate('query', s.nested), (c) => c.text(''));
      export default app;`,
  }, { entry: 'src/app.ts' });
  const params = (path: string) => byName(doc.paths[path].get);

  it('documents every field of a spread factory result, from another file', () => {
    const p = params('/list');
    expect(Object.keys(p)).toEqual(['page', 'limit', 'search', 'sort', 'order', 'sessionId']);
    expect(p.page.schema).toEqual({ type: 'integer', minimum: 1, default: 1 });
    expect(p.limit.schema).toEqual({ type: 'integer', minimum: 1, maximum: 100, default: 20 });
    expect(p.search.schema).toEqual({ type: 'string', minLength: 1, maxLength: 255 });
    expect(p.sort).toMatchObject({ required: false, schema: { type: 'string', enum: ['date'] } });
    expect(p.order.schema).toEqual({ type: 'string', enum: ['asc', 'desc'], default: 'asc' });
  });

  it('resolves the arguments of each call separately', () => {
    expect(params('/other').sort.schema).toEqual({ type: 'string', enum: ['name', 'age'] });
  });

  it('follows a stored result, .extend(factory()) and default parameters', () => {
    const limit50 = { type: 'number', maximum: 50, default: 10 };
    expect(params('/stored-spread').limit.schema).toEqual(limit50);
    expect(params('/stored-arg').limit.schema).toEqual(limit50);
    expect(params('/stored-arg').kind.schema).toEqual({ type: 'integer', enum: [50] });
    expect(params('/extended').limit.schema).toEqual({ type: 'number', maximum: 5, default: 3 });
    expect(Object.keys(params('/extended'))).toEqual(['a', 'limit', 'kind']);
  });

  it('reads a shape passed as a parameter, and arguments passed on by a factory', () => {
    expect(params('/wrapped').q.schema).toEqual({ type: 'string', maxLength: 9 });
    expect(Object.keys(params('/wrapped'))).toEqual(['q', 'extra']);
    expect(params('/wrapped-arg').q.schema).toEqual({ type: 'string', maxLength: 9 });
    expect(params('/nested').k.schema).toEqual({ type: 'string', enum: ['x', 'y'] });
  });

  it('reports nothing for them', () => {
    expect(result.diagnostics!.filter(d => d.level === 'warning')).toEqual([]);
  });
});

describe('options and conditions the generator cannot know', () => {
  const { doc } = scan({
    'src/app.ts': `${HEADER}
      const admin = Math.random() > 0.5;
      const opts = JSON.parse('{}') as { max?: number };
      const limited = ({ max = 100 }: { max?: number } = {}) => ({ limit: z.number().max(max) });
      const Base = z.object({ name: z.string(), age: z.number() });
      const app = new Hono();
      const spread = z.object({ ...limited({ ...opts }) });
      const variable = z.object({ ...limited(opts) });
      const after = z.object({ ...limited({ ...opts, max: 5 }) });
      const left = z.object({ ...limited({}) });
      const none = z.object({ ...limited() });
      app.post('/extend', zValidator('json', Base.extend({ ...(admin ? { name: z.number(), role: z.string() } : {}), age: z.string() })), (c) => c.text(''));
      app.get('/spread', zValidator('query', spread), (c) => c.text(''));
      app.get('/variable', zValidator('query', variable), (c) => c.text(''));
      app.get('/after', zValidator('query', after), (c) => c.text(''));
      app.get('/left', zValidator('query', left), (c) => c.text(''));
      app.get('/none', zValidator('query', none), (c) => c.text(''));
      export default app;`,
  }, { entry: 'src/app.ts' });

  it('keeps a base field that .extend() replaces only under a condition', () => {
    expect((doc.paths['/extend'] as any).post.requestBody.content['application/json'].schema).toEqual({
      type: 'object',
      properties: { name: { anyOf: [{ type: 'string' }, { type: 'number' }] }, age: { type: 'string' }, role: { type: 'string' } },
      required: ['name', 'age'],
    });
  });

  it('uses the default of an option only when it is certainly left out', () => {
    const maximum = (path: string) => byName((doc.paths[path] as any).get).limit.schema.maximum;
    expect(maximum('/spread')).toBeUndefined();
    expect(maximum('/variable')).toBeUndefined();
    expect(maximum('/after')).toBe(5);
    expect(maximum('/left')).toBe(100);
    expect(maximum('/none')).toBe(100);
  });
});

describe('component names', () => {
  it('uses .meta({ id }) as the component name and the variable name otherwise', () => {
    const { doc, lint } = scan({
      'app.ts': `${HEADER}
        const type = z.enum(['a', 'b']).meta({ id: 'SessionType', description: 'Kind of session' });
        const Plain = z.enum(['x', 'y']);
        const app = new Hono();
        app.get('/s', zValidator('query', z.object({ type, plain: Plain })), (c) => c.text(''));`,
    });
    expect(Object.keys(doc.components!.schemas!).sort()).toEqual(['Plain', 'SessionType']);
    expect(byName(doc.paths['/s']!.get).type.schema).toEqual({ $ref: '#/components/schemas/SessionType' });
    expect(lint).toEqual([]);
  });
});
