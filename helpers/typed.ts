import type { Context, TypedResponse } from 'hono';
import type { StatusCode } from 'hono/utils/http-status';

/**
 * Anything that looks like a schema: Zod 3 (`_output`), Zod 4 (`_zod`), or any Standard Schema
 * (`~standard`: Zod >= 3.24, Valibot, ArkType). No dependency on a specific zod version, so the helper
 * works regardless of which zod major the application uses.
 */
export type SchemaLike = { '~standard': unknown } | { _output: unknown } | { _zod: { output: unknown } };

/** The output type of a schema. */
export type InferSchemaOutput<S> =
  S extends { '~standard': { types?: infer T } }
    ? NonNullable<T> extends { output: infer O } ? O : InferLegacy<S>
    : InferLegacy<S>;

type InferLegacy<S> =
  S extends { _output: infer O } ? O :
  S extends { _zod: { output: infer O } } ? O :
  unknown;

/**
 * Returns `c.json(data, status)` while letting the generator know the response schema.
 * The `data` argument is type-checked against the schema at compile time; nothing is validated at runtime.
 *
 * @example
 * return typed(c, UserSchema, user)            // 200
 * return typed(c, ErrorSchema, { error }, 404)
 */
export function typed<S extends SchemaLike, U extends StatusCode = 200>(
  c: Context<any, any, any>,
  schema: S,
  data: InferSchemaOutput<S>,
  status?: U
): Response & TypedResponse<InferSchemaOutput<S>, U, 'json'> {
  void schema;
  return c.json(data as any, (status ?? 200) as any) as any;
}

/** @deprecated Build response envelopes with Zod schema factories instead, e.g. `const ApiResponse = <T extends z.ZodTypeAny>(data: T) => z.object({ status: z.literal('ok'), data })`. */
export const apiResponse = <T>(data: T) => ({ status: 'ok' as const, message: 'Success', data });

/** @deprecated See `apiResponse`. */
export const paginatedApiResponse = <T>(data: T[]) => ({
  status: 'ok' as const,
  data,
  pagination: {
    page: 1,
    limit: 10,
    total: data.length,
    totalPages: 1
  }
});
