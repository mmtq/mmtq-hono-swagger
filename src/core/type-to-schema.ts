import { Node, Type, ts } from 'ts-morph';
import { NULL_SCHEMA, makeNullable } from './nullable';

/**
 * Converts the TypeScript type of an expression to an OpenAPI 3.0 schema, following JSON serialization
 * semantics (Date -> string, functions/undefined dropped, toJSON respected for Date).
 *
 * Used to document plain `c.json(data, status)` responses without requiring the `typed()` helper.
 */
export function typeToSchema(type: Type, location: Node, maxDepth = 8): any {
  return convert(type, location, 0, maxDepth, new Set());
}

function convert(type: Type, location: Node, depth: number, maxDepth: number, seen: Set<Type>): any {
  if (depth > maxDepth) return {};
  if (type.isAny() || type.isUnknown() || isAnyValue(type)) return {};
  if (type.isNull()) return { ...NULL_SCHEMA };
  if (type.isUndefined() || type.isVoid() || type.isNever()) return {};

  if (type.isStringLiteral()) return { type: 'string', enum: [type.getLiteralValue()] };
  if (type.isNumberLiteral()) {
    const v = type.getLiteralValue() as number;
    return { type: Number.isInteger(v) ? 'integer' : 'number', enum: [v] };
  }
  if (type.isBooleanLiteral()) return { type: 'boolean', enum: [type.getText() === 'true'] };
  if (type.isString() || type.isTemplateLiteral()) return { type: 'string' };
  if (type.isNumber()) return { type: 'number' };
  if (type.isBoolean()) return { type: 'boolean' };
  if (type.getFlags() & (ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral)) return { type: 'integer', format: 'int64' };

  if (type.isUnion()) {
    let members = type.getUnionTypes();
    const nullable = members.some(m => m.isNull());
    members = members.filter(m => !m.isNull() && !m.isUndefined() && !m.isVoid());

    // `boolean` is represented as the union `true | false`: collapse it back into one boolean member
    const isBoolean = members.filter(m => m.isBooleanLiteral()).length === 2;
    const rest = isBoolean ? members.filter(m => !m.isBooleanLiteral()) : members;

    let schema: any;
    if (!isBoolean && rest.length === 0) schema = {};
    else if (isAnyStatusCode(rest)) schema = { type: 'integer' };
    else if (isBoolean && rest.length === 0) schema = { type: 'boolean' };
    else if (!isBoolean && rest.every(m => m.isStringLiteral())) schema = { type: 'string', enum: rest.map(m => m.getLiteralValue()) };
    else if (!isBoolean && rest.every(m => m.isNumberLiteral())) schema = { type: 'number', enum: rest.map(m => m.getLiteralValue()) };
    else {
      const parts = [
        ...(isBoolean ? [{ type: 'boolean' }] : []),
        ...rest.map(m => convert(m, location, depth + 1, maxDepth, seen))
      ];
      const distinct = dedupe(parts);
      schema = distinct.length === 1 ? distinct[0] : { anyOf: distinct };
    }
    if (nullable) schema = makeNullable(schema);
    return schema;
  }

  if (type.isIntersection()) {
    // `T & {}` (NonNullable<T>) is T
    const parts = type.getIntersectionTypes().filter(t => !isAnyValue(t)).map(t => convert(t, location, depth + 1, maxDepth, seen));
    if (parts.every(p => p.type === 'object' && p.properties)) {
      const properties: Record<string, any> = {};
      const required = new Set<string>();
      for (const p of parts) {
        Object.assign(properties, p.properties);
        (p.required ?? []).forEach((r: string) => required.add(r));
      }
      return withRequired({ type: 'object', properties }, [...required]);
    }
    return parts.length === 1 ? parts[0] : { allOf: parts };
  }

  if (type.isArray() || type.isReadonlyArray()) {
    const element = type.getArrayElementType() ?? type.getTypeArguments()[0];
    return { type: 'array', items: element ? convert(element, location, depth + 1, maxDepth, seen) : {} };
  }
  if (type.isTuple()) {
    const elements = type.getTupleElements().map(t => convert(t, location, depth + 1, maxDepth, seen));
    const distinct = dedupe(elements);
    return {
      type: 'array',
      items: distinct.length === 1 ? distinct[0] : distinct.length === 0 ? {} : { anyOf: distinct },
      minItems: elements.length,
      maxItems: elements.length
    };
  }

  const symbolName = type.getSymbol()?.getName() ?? type.getAliasSymbol()?.getName();
  if (symbolName === 'Date') return { type: 'string', format: 'date-time' };
  if (symbolName === 'Map' || symbolName === 'Set' || symbolName === 'WeakMap' || symbolName === 'WeakSet') return { type: 'object' };
  if (symbolName === 'Promise') {
    const [inner] = type.getTypeArguments();
    return inner ? convert(inner, location, depth, maxDepth, seen) : {};
  }
  if (type.getCallSignatures().length > 0 && type.getProperties().length === 0) return {};

  if (type.isObject()) {
    if (seen.has(type)) return { type: 'object' }; // recursive type
    // JSON.stringify serializes what toJSON() returns (class instances with a custom shape, Decimal, ObjectId...)
    const toJSON = type.getProperty('toJSON');
    if (toJSON) {
      const signature = toJSON.getTypeAtLocation(location).getCallSignatures()[0];
      if (signature) {
        seen.add(type);
        try {
          return convert(signature.getReturnType(), location, depth + 1, maxDepth, seen);
        } finally {
          seen.delete(type);
        }
      }
    }
    seen.add(type);
    try {
      const properties: Record<string, any> = {};
      const required: string[] = [];
      for (const prop of type.getProperties()) {
        const name = prop.getName();
        if (name.startsWith('__@') || name.startsWith('#')) continue; // symbol-keyed, ES private fields
        const decl = prop.getValueDeclaration() ?? prop.getDeclarations()[0];
        // Class getters/setters live on the prototype, so JSON.stringify skips them (object-literal getters are own properties)
        if (decl && (Node.isGetAccessorDeclaration(decl) || Node.isSetAccessorDeclaration(decl)) && isClassMember(decl)) continue;
        const propType = decl ? prop.getTypeAtLocation(decl) : prop.getTypeAtLocation(location);
        // JSON.stringify drops functions
        if (propType.getCallSignatures().length > 0 && propType.getProperties().every(p => p.getName() === 'prototype')) continue;
        const optional = prop.isOptional() || (propType.isUnion() && propType.getUnionTypes().some(t => t.isUndefined()));
        properties[name] = convert(propType, location, depth + 1, maxDepth, seen);
        if (!optional) required.push(name);
      }
      const schema: any = withRequired({ type: 'object', properties }, required);
      const indexType = type.getStringIndexType() ?? type.getNumberIndexType();
      if (indexType) schema.additionalProperties = convert(indexType, location, depth + 1, maxDepth, seen);
      if (Object.keys(properties).length === 0) delete schema.properties;
      return schema;
    } finally {
      seen.delete(type);
    }
  }
  return {};
}

/**
 * Types that accept any JSON value: Hono's recursive `JSONValue` (what `unknown` becomes in a response type), and the
 * bare `{}` that `unknown ?? null` leaves. The type of an empty object literal is a real empty object.
 */
function isAnyValue(type: Type): boolean {
  if (type.getAliasSymbol()?.getName() === 'JSONValue') return true;
  if (!type.isAnonymous() || type.getText() !== '{}') return false;
  return !(type.getObjectFlags() & ts.ObjectFlags.ObjectLiteral);
}

/** The members of Hono's `StatusCode`; -1 stands for "unofficial" codes. */
const STATUS_CODES = new Set([
  -1, 100, 101, 102, 103, 200, 201, 202, 203, 204, 205, 206, 207, 208, 226, 300, 301, 302, 303, 304, 305, 306, 307, 308,
  400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411, 412, 413, 414, 415, 416, 417, 418, 421, 422, 423, 424, 425, 426, 428, 429, 431, 451,
  500, 501, 502, 503, 504, 505, 506, 507, 508, 510, 511
]);

/** A wide status type such as `ContentfulStatusCode`: listing every HTTP status says nothing about the value. */
function isAnyStatusCode(members: Type[]): boolean {
  return members.length > 10 && members.every(m => m.isNumberLiteral() && STATUS_CODES.has(m.getLiteralValue() as number));
}

function isClassMember(decl: Node): boolean {
  const parent = decl.getParent();
  return !!parent && (Node.isClassDeclaration(parent) || Node.isClassExpression(parent));
}

function withRequired(schema: any, required: string[]): any {
  if (required.length) schema.required = required;
  return schema;
}

function dedupe(parts: any[]): any[] {
  const seen = new Set<string>();
  return parts.filter(p => {
    const key = JSON.stringify(p);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Statically known literal values of a type: `200`, `200 | 404`, `'a'` ... */
export function literalValuesOfType(type: Type): Array<string | number> | undefined {
  const members = type.isUnion() ? type.getUnionTypes() : [type];
  const values: Array<string | number> = [];
  for (const m of members) {
    if (m.isNumberLiteral() || m.isStringLiteral()) values.push(m.getLiteralValue() as string | number);
    else return undefined;
  }
  return values.length ? values : undefined;
}
