/** OpenAPI 3.0 null handling shared by the Zod and the TypeScript-type converters. */

/**
 * OpenAPI 3.0 has no `null` type: a `nullable` schema needs a `type`, and `null` must be listed in `enum`.
 * (This is what `z.null()` produces; it is the accepted way to say "only null" in 3.0.)
 */
export const NULL_SCHEMA = { type: 'string', nullable: true, enum: [null] };

export function isNullSchema(schema: any): boolean {
  return !!schema && schema.nullable === true && Array.isArray(schema.enum) && schema.enum.length === 1 && schema.enum[0] === null;
}

/** `A | null` becomes `A` with `nullable: true` (the 3.0 way); other unions stay `anyOf`. */
export function unionOf(options: any[]): any {
  if (options.length === 1) return options[0];
  const withoutNull = options.filter(o => !isNullSchema(o));
  if (withoutNull.length === 1 && withoutNull.length < options.length) return makeNullable(withoutNull[0]);
  return { anyOf: options };
}

/** One of two schemas. */
export function eitherSchema(a: any, b: any): any {
  return JSON.stringify(a) === JSON.stringify(b) ? a : unionOf([a, b]);
}

/** OpenAPI 3.0 has no `null` type: use `nullable: true`. */
export function makeNullable(schema: any): any {
  if (!schema || typeof schema !== 'object') return { nullable: true };
  if (typeof schema.$ref === 'string') return { allOf: [schema], nullable: true };
  if (Object.keys(schema).length === 0) return schema; // `any` already allows null
  if (!schema.type) {
    // `nullable` is only valid next to a `type`: add null as one more option instead
    if (Array.isArray(schema.anyOf)) return { ...schema, anyOf: [...schema.anyOf, { ...NULL_SCHEMA }] };
    return { anyOf: [schema, { ...NULL_SCHEMA }] };
  }
  return { ...schema, nullable: true };
}

