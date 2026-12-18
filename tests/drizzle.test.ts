import { describe, it, expect } from 'vitest';
import { scan, HEADER } from './helpers';

const TABLE = `
import { pgTable, serial, text, integer, boolean, timestamp } from 'drizzle-orm/pg-core';
export const products = pgTable('products', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  price: integer('price').notNull(),
  inStock: boolean('in_stock').notNull().default(true),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});
`;

const body = (doc: any, path: string, method = 'post') =>
  doc.paths[path][method].requestBody.content['application/json'].schema;

describe('drizzle-zod schemas (type fallback + static refinements)', () => {
  const { doc, result } = scan({
    'db/schema.ts': `${TABLE}
      import { z } from 'zod';
      import { createSelectSchema, createInsertSchema, createUpdateSchema } from 'drizzle-zod';
      export const ProductSelect = createSelectSchema(products);
      export const ProductInsert = createInsertSchema(products, {
        name: (s) => s.min(3).describe('Product name'),
      }).omit({ id: true, createdAt: true });
      export const ProductUpdate = createUpdateSchema(products, {
        description: (s) => s.max(500),
        price: z.number().int().positive(),
      }).omit({ id: true });
      export const ProductCreateWithTags = ProductInsert.extend({ tags: z.array(z.string()) });`,
    'app.ts': `${HEADER}
      import { ProductSelect, ProductInsert, ProductUpdate, ProductCreateWithTags } from './db/schema';
      import { typed } from '../../../helpers/typed';
      const app = new Hono();
      app.get('/products/:id', (c) => typed(c, ProductSelect, null as any));
      app.post('/products', zValidator('json', ProductInsert), (c) => c.text('x'));
      app.patch('/products/:id', zValidator('json', ProductUpdate), (c) => c.text('x'));
      app.post('/products/tagged', zValidator('json', ProductCreateWithTags), (c) => c.text('x'));`
  });
  const schemas = doc.components!.schemas! as any;

  it('documents select schemas from the column types', () => {
    expect(doc.paths['/products/{id}'].get.responses['200'].content['application/json'].schema)
      .toEqual({ $ref: '#/components/schemas/ProductSelect' });
    const s = schemas.ProductSelect;
    expect(s.properties.id).toEqual({ type: 'number' });
    expect(s.properties.name).toEqual({ type: 'string' });
    expect(s.properties.description).toEqual({ type: 'string', nullable: true });
    expect(s.properties.inStock).toEqual({ type: 'boolean' });
    expect(s.properties.createdAt).toEqual({ type: 'string', format: 'date-time' });
    expect(s.required.sort()).toEqual(['createdAt', 'description', 'id', 'inStock', 'name', 'price']);
  });

  it('applies function refinements on top of the column schema and keeps .omit()', () => {
    expect(body(doc, '/products')).toEqual({ $ref: '#/components/schemas/ProductInsert' });
    const s = schemas.ProductInsert;
    expect(Object.keys(s.properties).sort()).toEqual(['description', 'inStock', 'name', 'price']);
    expect(s.properties.name).toMatchObject({ type: 'string', minLength: 3, description: 'Product name' });
    expect(s.properties.inStock).toEqual({ type: 'boolean' });
    expect(s.required.sort()).toEqual(['name', 'price']);
  });

  it('uses direct schema refinements as-is and keeps update columns optional', () => {
    const s = schemas.ProductUpdate;
    expect(s.properties.description).toMatchObject({ type: 'string', maxLength: 500, nullable: true });
    expect(s.properties.price).toMatchObject({ type: 'integer' });
    expect(s.properties.inStock).toEqual({ type: 'boolean' });
    expect(s.properties.id).toBeUndefined();
    // a directly passed schema replaces the column schema entirely, so price is required (drizzle-zod behaviour)
    expect(s.required).toEqual(['price']);
  });

  it('supports .extend() on drizzle schemas', () => {
    const s = body(doc, '/products/tagged');
    const resolved = s.$ref ? schemas[s.$ref.split('/').pop()] : s;
    expect(resolved.properties.tags).toEqual({ type: 'array', items: { type: 'string' } });
    expect(resolved.properties.name).toMatchObject({ minLength: 3 });
  });

  it('reports type-derived schemas as info, not warnings', () => {
    const diags = result.diagnostics ?? [];
    expect(diags.filter((d: any) => d.level === 'warning')).toEqual([]);
    expect(diags.some((d: any) => d.level === 'info' && /TypeScript type/.test(d.message))).toBe(true);
  });
});

describe('type fallback for non-Zod schema expressions', () => {
  it('documents a schema from a helper the extractor cannot read, using its output type', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        declare function makeSchema(): z.ZodType<{ id: string; active?: boolean; tags: string[] }>;
        const Opaque = makeSchema();
        const app = new Hono();
        app.post('/x', zValidator('json', Opaque), (c) => c.text('x'));`
    });
    const schema = doc.paths['/x'].post.requestBody.content['application/json'].schema;
    const resolved = schema.$ref ? (doc.components!.schemas as any)[schema.$ref.split('/').pop()] : schema;
    expect(resolved).toEqual({
      type: 'object',
      properties: { id: { type: 'string' }, active: { type: 'boolean' }, tags: { type: 'array', items: { type: 'string' } } },
      required: ['id', 'tags'],
    });
  });

  it('infers optional booleans in c.json() responses as boolean', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        const app = new Hono();
        app.get('/x', (c) => c.json({ ok: undefined as boolean | undefined, flag: false as boolean, yes: true as const }));`
    });
    const s = doc.paths['/x'].get.responses['200'].content['application/json'].schema;
    expect(s.properties.ok).toEqual({ type: 'boolean' });
    expect(s.properties.flag).toEqual({ type: 'boolean' });
    expect(s.properties.yes).toEqual({ type: 'boolean', enum: [true] });
  });
});

describe('chained methods on drizzle-zod schemas', () => {
  const { doc } = scan({
    'db/schema.ts': `${TABLE}
      import { z } from 'zod';
      import { createInsertSchema, createSelectSchema } from 'drizzle-zod';
      const Base = createInsertSchema(products, { name: (s) => s.min(3) });
      export const Picked = Base.pick({ name: true, price: true });
      export const AllOptional = Base.omit({ id: true, createdAt: true }).partial();
      export const AllRequired = Base.pick({ name: true, description: true }).required();
      export const Merged = createSelectSchema(products).pick({ id: true }).merge(z.object({ note: z.string() }));
      export const Extended = Base.omit({ id: true }).extend({ name: z.string().max(10), tags: z.array(z.string()).optional() });`,
    'app.ts': `${HEADER}
      import * as S from './db/schema';
      const app = new Hono();
      app.post('/picked', zValidator('json', S.Picked), (c) => c.text('x'));
      app.post('/partial', zValidator('json', S.AllOptional), (c) => c.text('x'));
      app.post('/required', zValidator('json', S.AllRequired), (c) => c.text('x'));
      app.post('/merged', zValidator('json', S.Merged), (c) => c.text('x'));
      app.post('/extended', zValidator('json', S.Extended), (c) => c.text('x'));`
  });
  const get = (p: string) => {
    const s = body(doc, p);
    return s.$ref ? (doc.components!.schemas as any)[s.$ref.split('/').pop()] : s;
  };

  it('.pick() keeps only the picked fields', () => {
    const s = get('/picked');
    expect(Object.keys(s.properties).sort()).toEqual(['name', 'price']);
    expect(s.properties.name).toMatchObject({ minLength: 3 });
    expect(s.required.sort()).toEqual(['name', 'price']);
  });

  it('.partial() makes every field optional', () => {
    const s = get('/partial');
    expect(Object.keys(s.properties).sort()).toEqual(['description', 'inStock', 'name', 'price']);
    expect(s.required).toBeUndefined();
  });

  it('.required() makes optional columns required', () => {
    expect(get('/required').required.sort()).toEqual(['description', 'name']);
  });

  it('.merge() adds fields from another schema', () => {
    const s = get('/merged');
    expect(Object.keys(s.properties).sort()).toEqual(['id', 'note']);
    expect(s.required.sort()).toEqual(['id', 'note']);
  });

  it('.extend() adds new fields and overrides existing ones', () => {
    const s = get('/extended');
    expect(s.properties.tags).toEqual({ type: 'array', items: { type: 'string' } });
    expect(s.properties.name).toEqual({ type: 'string', maxLength: 10 });
    expect(s.properties.createdAt).toBeDefined();
    expect(s.required).toContain('name');
    expect(s.required).not.toContain('tags');
  });
});
