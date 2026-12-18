import { describe, it, expect } from 'vitest';
import { Project, SyntaxKind } from 'ts-morph';
import { extractZodSchema, SchemaRegistry } from '../src/core/zod-extractor';
import { scan, HEADER } from './helpers';

/** Converts the initializer of `const schema = ...` (last one in the file). */
function convert(code: string, registry?: SchemaRegistry) {
  const project = new Project({ useInMemoryFileSystem: true });
  const sf = project.createSourceFile('/test.ts', `import { z } from 'zod';\n${code}`);
  const decl = sf.getVariableDeclarations().filter(d => d.getName() === 'schema').pop()!;
  const diagnostics: any[] = [];
  const schema = extractZodSchema(decl.getInitializerOrThrow(), project.getTypeChecker(), { registry, diagnostics });
  return { schema, diagnostics };
}

describe('Zod extractor', () => {
  it('should extract a simple zod object schema', () => {
    const project = new Project();
    const sourceFile = project.createSourceFile('test.ts', `
      import { z } from 'zod';
      export const schema = z.object({
        name: z.string(),
        age: z.number().int().min(0)
      });
    `);
    const objCall = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression).find(c => c.getExpression().getText() === 'z.object');
    expect(extractZodSchema(objCall!, project.getTypeChecker())).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string' },
        age: { type: 'integer', minimum: 0 }
      },
      required: ['name', 'age']
    });
  });

  it('should extract nested objects and arrays', () => {
    const { schema } = convert(`const schema = z.object({
      tags: z.array(z.string()),
      meta: z.object({ active: z.boolean() }).optional()
    });`);
    expect(schema).toEqual({
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'string' } },
        meta: { type: 'object', properties: { active: { type: 'boolean' } }, required: ['active'] }
      },
      required: ['tags']
    });
  });

  it('detects optionality from .optional(), .nullish(), .default() and referenced optional schemas', () => {
    const { schema } = convert(`
      const MaybeName = z.string().optional();
      const schema = z.object({
        a: z.string().optional().describe('x'),
        b: z.string().nullish(),
        c: z.number().default(1),
        d: MaybeName,
        e: z.optional(z.string()),
        f: z.string()
      });`);
    expect(schema.required).toEqual(['f']);
    expect(schema.properties.b).toEqual({ type: 'string', nullable: true });
    expect(schema.properties.c).toEqual({ type: 'number', default: 1 });
  });

  it('uses OpenAPI 3.0 nullable instead of type arrays', () => {
    const { schema } = convert(`const schema = z.object({ a: z.string().nullable(), b: z.enum(['x', 'y']).nullable() });`);
    expect(schema.properties.a).toEqual({ type: 'string', nullable: true });
    expect(schema.properties.b).toEqual({ type: 'string', enum: ['x', 'y'], nullable: true });
  });

  it('writes z.null() and unions with null so that OpenAPI 3.0 validators accept them', () => {
    const { schema } = convert(`const schema = z.object({
      only: z.null(),
      coupon: z.union([z.string().length(8), z.null()]),
      either: z.string().or(z.null()),
      many: z.union([z.string(), z.number(), z.null()])
    });`);
    // `nullable` always comes with a `type`; "string | null" is the string schema marked nullable
    expect(schema.properties.only).toEqual({ type: 'string', nullable: true, enum: [null] });
    expect(schema.properties.coupon).toEqual({ type: 'string', minLength: 8, maxLength: 8, nullable: true });
    expect(schema.properties.either).toEqual({ type: 'string', nullable: true });
    expect(schema.properties.many.anyOf).toHaveLength(3);
  });

  it('handles extend/merge/pick/omit/partial/required/strict', () => {
    const { schema } = convert(`
      const Base = z.object({ id: z.string(), name: z.string(), age: z.number().optional() });
      const Ext = Base.extend({ email: z.string().email() });
      const Merged = Ext.merge(z.object({ role: z.enum(['a', 'b']) }));
      const schema = z.object({
        picked: Merged.pick({ id: true, role: true }),
        omitted: Merged.omit({ id: true, age: true, name: true, role: true }),
        partial: Base.partial(),
        partialSome: Base.partial({ name: true }),
        req: Base.required(),
        strict: Base.pick({ id: true }).strict()
      });`);
    expect(schema.properties.picked).toEqual({
      type: 'object',
      properties: { id: { type: 'string' }, role: { type: 'string', enum: ['a', 'b'] } },
      required: ['id', 'role']
    });
    expect(schema.properties.omitted).toEqual({ type: 'object', properties: { email: { type: 'string', format: 'email' } }, required: ['email'] });
    expect(schema.properties.partial.required).toBeUndefined();
    expect(schema.properties.partialSome.required).toEqual(['id']);
    expect(schema.properties.req.required).toEqual(['id', 'name', 'age']);
    expect(schema.properties.strict.additionalProperties).toBe(false);
  });

  it('supports unions, discriminated unions, records, tuples, literals, enums and intersections', () => {
    const { schema } = convert(`
      enum Role { Admin = 'admin', User = 'user' }
      const ROLES = ['x', 'y'] as const;
      const schema = z.object({
        u: z.union([z.string(), z.number()]),
        o: z.string().or(z.number()),
        rec: z.record(z.string(), z.number()),
        tup: z.tuple([z.string(), z.number()]),
        lit: z.literal(-1),
        native: z.nativeEnum(Role),
        constEnum: z.enum(ROLES),
        inter: z.intersection(z.object({ a: z.string() }), z.object({ b: z.string() })),
        date: z.date(),
        coerced: z.coerce.number().int().positive(),
        file: z.instanceof(File),
        big: z.bigint(),
        any: z.any()
      });`);
    const p = schema.properties;
    expect(p.u).toEqual({ anyOf: [{ type: 'string' }, { type: 'number' }] });
    expect(p.o).toEqual({ anyOf: [{ type: 'string' }, { type: 'number' }] });
    expect(p.rec).toEqual({ type: 'object', additionalProperties: { type: 'number' } });
    expect(p.tup).toEqual({ type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] }, minItems: 2, maxItems: 2 });
    expect(p.lit).toEqual({ type: 'integer', enum: [-1] });
    expect(p.native).toEqual({ type: 'string', enum: ['admin', 'user'] });
    expect(p.constEnum).toEqual({ type: 'string', enum: ['x', 'y'] });
    expect(p.inter).toEqual({ type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['a', 'b'] });
    expect(p.date).toEqual({ type: 'string', format: 'date-time' });
    expect(p.coerced).toEqual({ type: 'integer', minimum: 0, exclusiveMinimum: true });
    expect(p.file).toEqual({ type: 'string', format: 'binary' });
    expect(p.big).toEqual({ type: 'integer', format: 'int64' });
    expect(p.any).toEqual({});
  });

  it('evaluates defaults, descriptions and regexes safely', () => {
    const { schema } = convert(`
      const MAX = 20;
      const schema = z.object({
        list: z.array(z.string()).default([]),
        obj: z.object({}).default({}),
        name: z.string().max(MAX).describe(\`The name\`),
        code: z.string().regex(/^[a-z]+\\/x$/i),
        meta: z.string().meta({ description: 'Meta', example: 'abc' })
      });`);
    expect(schema.properties.list.default).toEqual([]);
    expect(schema.properties.obj.default).toEqual({});
    expect(schema.properties.name).toEqual({ type: 'string', maxLength: 20, description: 'The name' });
    expect(schema.properties.code.pattern).toBe('^[a-z]+\\/x$');
    expect(schema.properties.meta).toEqual({ type: 'string', description: 'Meta', example: 'abc' });
  });

  it('supports Zod 4 top-level formats and object helpers', () => {
    const { schema } = convert(`const schema = z.strictObject({
      email: z.email(),
      id: z.uuid(),
      when: z.iso.datetime(),
      day: z.iso.date(),
      n: z.int(),
      loose: z.looseObject({ a: z.string() })
    });`);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.email).toEqual({ type: 'string', format: 'email' });
    expect(schema.properties.id).toEqual({ type: 'string', format: 'uuid' });
    expect(schema.properties.when).toEqual({ type: 'string', format: 'date-time' });
    expect(schema.properties.day).toEqual({ type: 'string', format: 'date' });
    expect(schema.properties.n).toEqual({ type: 'integer' });
  });

  it('keeps quoted, computed and spread properties', () => {
    const { schema } = convert(`
      const KEY = 'x-computed';
      const Base = z.object({ base: z.string() });
      const shape = { fromShape: z.number() };
      const schema = z.object({ 'x-api-key': z.string(), [KEY]: z.string(), ...Base.shape, ...shape });`);
    expect(Object.keys(schema.properties)).toEqual(['x-api-key', 'x-computed', 'base', 'fromShape']);
    expect(schema.required).toEqual(['x-api-key', 'x-computed', 'base', 'fromShape']);
  });

  it('inlines user-defined schema factories (envelopes / pagination)', () => {
    const { schema } = convert(`
      const Item = z.object({ id: z.string() });
      function paginated<T extends z.ZodTypeAny>(item: T) {
        return z.object({ items: z.array(item), total: z.number() });
      }
      const envelope = <T extends z.ZodTypeAny>(data: T) => z.object({ ok: z.literal(true), data });
      const schema = envelope(paginated(Item));`);
    expect(schema).toEqual({
      type: 'object',
      properties: {
        ok: { type: 'boolean', enum: [true] },
        data: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
            total: { type: 'number' }
          },
          required: ['items', 'total']
        }
      },
      required: ['ok', 'data']
    });
  });

  it('registers named schemas as components and handles recursive z.lazy schemas', () => {
    const registry = new SchemaRegistry();
    const { schema } = convert(`
      const Category: z.ZodType<any> = z.lazy(() => z.object({ name: z.string(), children: z.array(Category) }));
      const schema = z.object({ root: Category, list: z.array(Category) });`, registry);
    expect(schema.properties.root).toEqual({ $ref: '#/components/schemas/Category' });
    expect(registry.components.Category).toEqual({
      type: 'object',
      properties: { name: { type: 'string' }, children: { type: 'array', items: { $ref: '#/components/schemas/Category' } } },
      required: ['name', 'children']
    });
  });

  it('reports unsupported constructs as diagnostics instead of failing', () => {
    const { schema, diagnostics } = convert(`declare const external: any; const schema = z.object({ a: makeIt(), b: external });`);
    expect(schema.properties).toEqual({ a: {}, b: {} });
    expect(diagnostics.length).toBeGreaterThan(0);
  });
});

describe('schemas across files', () => {
  it('resolves imported schemas, re-exports and namespace imports', () => {
    const { doc } = scan({
      'schemas/user.ts': `import { z } from 'zod'; export const User = z.object({ id: z.string() });`,
      'schemas/index.ts': `export * from './user'; export { User as Person } from './user';`,
      'app.ts': `${HEADER}
        import { User, Person } from './schemas';
        import * as S from './schemas/user';
        import { typed } from '../../../helpers/typed';
        const app = new Hono();
        app.get('/a', (c) => typed(c, User, { id: '1' }));
        app.get('/b', (c) => typed(c, Person, { id: '1' }));
        app.get('/c', (c) => typed(c, S.User, { id: '1' }));
        app.get('/d', (c) => typed(c, z.array(User), []));`
    });
    const ref = { $ref: '#/components/schemas/User' };
    expect(doc.paths['/a'].get.responses['200'].content['application/json'].schema).toEqual(ref);
    expect(doc.paths['/b'].get.responses['200'].content['application/json'].schema).toEqual(ref);
    expect(doc.paths['/c'].get.responses['200'].content['application/json'].schema).toEqual(ref);
    expect(doc.paths['/d'].get.responses['200'].content['application/json'].schema).toEqual({ type: 'array', items: ref });
    expect(doc.components!.schemas!.User).toEqual({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] });
  });

  it('gives distinct component names to different schemas with the same name', () => {
    const { doc } = scan({
      'a.ts': `import { z } from 'zod'; export const Item = z.object({ a: z.string() });`,
      'b.ts': `import { z } from 'zod'; export const Item = z.object({ b: z.string() });`,
      'app.ts': `${HEADER}
        import { Item as A } from './a';
        import { Item as B } from './b';
        const app = new Hono();
        app.post('/a', zValidator('json', A), (c) => c.text('x'));
        app.post('/b', zValidator('json', B), (c) => c.text('x'));`
    });
    expect(Object.keys(doc.components!.schemas!).sort()).toEqual(['Item', 'Item_2']);
  });
});
