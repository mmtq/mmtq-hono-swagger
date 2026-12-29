import { NULL_SCHEMA, eitherSchema, makeNullable, unionOf } from './nullable';
import { Node, SyntaxKind } from 'ts-morph';
import type { CallExpression, ParameterDeclaration, Type, TypeChecker } from 'ts-morph';
import { typeToSchema } from './type-to-schema';
import {
  unwrapExpression,
  resolveDeclaration,
  getValueExpression,
  getImportInfo,
  evaluateStatic,
  evaluateStaticNumber,
  evaluateStaticString,
  getPropertyName,
  getCalleeNames,
  nodeKey,
  describeLocation
} from './ast-utils';
import type { Diagnostic } from './ir';

/**
 * Static (AST based) conversion of Zod schemas into OpenAPI 3.0 schema objects.
 *
 * We never execute user code: the Zod expression is read from the source and translated.
 * Supports Zod 3 and Zod 4 APIs. Anything we do not understand degrades to `{}` (any value)
 * and is reported as a diagnostic instead of crashing the generation.
 */

const COMPONENT_NAME_RE = /[^A-Za-z0-9._-]/g;

export class SchemaRegistry {
  readonly components: Record<string, any> = {};
  private readonly nameByKey = new Map<string, string>();
  private readonly optionalByKey = new Map<string, boolean>();
  private readonly usedNames = new Set<string>();

  has(key: string): boolean {
    return this.nameByKey.has(key);
  }

  nameOf(key: string): string | undefined {
    return this.nameByKey.get(key);
  }

  reserve(key: string, baseName: string): string {
    const existing = this.nameByKey.get(key);
    if (existing) return existing;
    const base = baseName.replace(COMPONENT_NAME_RE, '_') || 'Schema';
    let name = base;
    let counter = 2;
    while (this.usedNames.has(name)) name = `${base}_${counter++}`;
    this.usedNames.add(name);
    this.nameByKey.set(key, name);
    return name;
  }

  set(key: string, schema: any, optional: boolean): void {
    const name = this.nameByKey.get(key);
    if (!name) throw new Error(`Schema ${key} was not reserved`);
    this.components[name] = schema;
    this.optionalByKey.set(key, optional);
  }

  isOptional(key: string): boolean {
    return this.optionalByKey.get(key) ?? false;
  }

  /** Follows `$ref`s into the registry. */
  deref(schema: any, depth = 0): any {
    if (depth > 20 || !schema || typeof schema !== 'object') return schema;
    if (typeof schema.$ref === 'string') {
      const name = schema.$ref.replace('#/components/schemas/', '');
      const target = this.components[name];
      return target === undefined ? schema : this.deref(target, depth + 1);
    }
    return schema;
  }
}

export interface ZodExtractContext {
  /** When given, named (variable) object schemas become `$ref`s registered here. Without it everything is inlined. */
  registry?: SchemaRegistry;
  diagnostics?: Diagnostic[];
}

/** The fields of a `z.object()`. */
interface Shape {
  properties: Record<string, any>;
  required: string[];
  /** Fields that are only there under a condition the generator cannot know, and whether they are required then. */
  conditional?: Map<string, boolean>;
}

interface Converted {
  schema: any;
  /** Whether the value may be omitted from the parent object (`.optional()`, `.default()`, `.nullish()`) */
  optional: boolean;
}

const STRING_FORMATS: Record<string, string> = {
  email: 'email',
  url: 'uri',
  httpUrl: 'uri',
  uuid: 'uuid',
  uuidv4: 'uuid',
  uuidv6: 'uuid',
  uuidv7: 'uuid',
  guid: 'uuid',
  cuid: 'cuid',
  cuid2: 'cuid2',
  ulid: 'ulid',
  nanoid: 'nanoid',
  datetime: 'date-time',
  date: 'date',
  time: 'time',
  duration: 'duration',
  ip: 'ip',
  ipv4: 'ipv4',
  ipv6: 'ipv6',
  cidr: 'cidr',
  cidrv4: 'cidr',
  cidrv6: 'cidr',
  base64: 'byte',
  base64url: 'base64url',
  emoji: 'emoji',
  jwt: 'jwt',
  e164: 'e164',
  hostname: 'hostname',
  hex: 'hex'
};

/** Methods that do not change the documented (input) shape of a schema. */
const PASSTHROUGH_METHODS = new Set([
  'transform', 'refine', 'superRefine', 'check', 'brand', 'readonly', 'pipe', 'overwrite',
  'trim', 'toLowerCase', 'toUpperCase', 'lowercase', 'uppercase', 'normalize', 'finite', 'safe',
  'strip', 'catch', 'then', 'promise', 'sourceType', 'with', 'register', 'apply'
]);

/** drizzle-zod (and drizzle-orm/zod) schema builders: the base shape comes from TypeScript, refinements from the code. */
const DRIZZLE_FACTORIES = new Set(['createSelectSchema', 'createInsertSchema', 'createUpdateSchema']);

const UNKNOWN = Symbol('unknown');

class Converter {
  private readonly stack = new Set<string>();
  /** Function parameter -> the argument node (schema factories) or an already converted schema (drizzle refinements). */
  private readonly bindings = new Map<string, Node | Converted>();
  private readonly inlineCache = new Map<string, Converted>();
  private depth = 0;

  constructor(private readonly ctx: ZodExtractContext) {}

  convert(raw: Node | undefined): Converted {
    if (!raw) return { schema: {}, optional: false };
    if (this.depth > 60) {
      this.warn(raw, 'Zod schema is nested too deeply to document');
      return { schema: {}, optional: false };
    }
    this.depth++;
    try {
      return this.convertInner(unwrapExpression(raw));
    } finally {
      this.depth--;
    }
  }

  private convertInner(node: Node): Converted {
    if (Node.isIdentifier(node) || Node.isPropertyAccessExpression(node) || Node.isElementAccessExpression(node)) {
      return this.convertReference(node);
    }
    if (Node.isCallExpression(node)) return this.convertCall(node);
    if (Node.isArrowFunction(node) || Node.isFunctionExpression(node)) {
      // Used for z.lazy(() => X) style arguments
      return this.convert(getReturnExpression(node));
    }
    return this.fromType(node, `Unsupported schema expression: ${truncate(node.getText())}`);
  }

  // ---------------------------------------------------------------------------------
  // References: identifiers / property access pointing at a schema declared elsewhere
  // ---------------------------------------------------------------------------------
  private convertReference(node: Node): Converted {
    if (Node.isElementAccessExpression(node)) {
      this.warn(node, `Unsupported schema reference: ${truncate(node.getText())}`);
      return { schema: {}, optional: false };
    }
    const decl = resolveDeclaration(node);
    if (!decl) {
      return this.fromType(node, `Could not resolve schema "${truncate(node.getText())}" (is it imported from a file outside the project?)`);
    }

    // `options.item` in a factory called with `{ item: User }`
    const option = Node.isPropertyAccessExpression(node) ? this.argumentFor(node) : node;
    if (option !== node) return this.convert(option);

    if (Node.isParameterDeclaration(decl) || Node.isBindingElement(decl)) {
      const bound = this.bindings.get(nodeKey(decl));
      if (bound) return bound instanceof Node ? this.convert(bound) : clone(bound);
      const field = this.destructured(decl);
      if (field) return field;
      const init = decl.getInitializer();
      if (init) return this.convert(init);
      return this.fromType(node, `Schema "${node.getText()}" is a function parameter and cannot be resolved statically`);
    }

    if (Node.isGetAccessorDeclaration(decl)) {
      return this.convert(getReturnExpression(decl));
    }

    // Declarations without a readable value (e.g. `export declare const User: ZodObject<...>` in a compiled
    // package's .d.ts) are documented from their TypeScript type.
    const valueExpr = getValueExpression(decl);
    const compute = (): Converted => valueExpr
      ? this.convert(valueExpr)
      : this.fromType(node, `Could not find the definition of schema "${truncate(node.getText())}"`);

    const key = nodeKey(decl);
    const name = Node.isVariableDeclaration(decl) || Node.isPropertyAssignment(decl) ? metaId(valueExpr) ?? getDeclName(decl) : undefined;
    const registry = this.ctx.registry;
    // Module-level declarations cannot depend on factory parameters, so they are safe to cache and register
    const cacheable = isModuleLevel(decl);

    if (registry && name && cacheable) {
      if (this.stack.has(key)) {
        // Recursive schema (z.lazy): reference the component we are currently building
        const refName = registry.reserve(key, name);
        return { schema: ref(refName), optional: false };
      }
      if (registry.has(key) && registry.components[registry.nameOf(key)!] !== undefined) {
        return { schema: ref(registry.nameOf(key)!), optional: registry.isOptional(key) };
      }
      const cached = this.inlineCache.get(key);
      if (cached) return clone(cached);

      this.stack.add(key);
      let result: Converted;
      try {
        result = compute();
      } finally {
        this.stack.delete(key);
      }
      if (registry.has(key) || isComponentWorthy(result.schema)) {
        registry.reserve(key, name);
        registry.set(key, result.schema, result.optional);
        return { schema: ref(registry.nameOf(key)!), optional: result.optional };
      }
      this.inlineCache.set(key, result);
      return clone(result);
    }

    if (this.stack.has(key)) {
      // Recursive schema without a registry: cut the cycle
      return { schema: {}, optional: false };
    }
    this.stack.add(key);
    try {
      return compute();
    } finally {
      this.stack.delete(key);
    }
  }

  /** `page` in `const { page } = listQueryFields()`: the field of the shape it is taken from. */
  private destructured(element: Node): Converted | undefined {
    if (!Node.isBindingElement(element) || element.getDotDotDotToken()) return undefined;
    const variable = element.getParent().getParent();
    const value = Node.isVariableDeclaration(variable) ? variable.getInitializer() : undefined;
    if (!value) return undefined;
    const key = `destructured:${nodeKey(element)}`;
    if (this.stack.has(key)) return undefined;
    this.stack.add(key);
    try {
      const name = element.getPropertyNameNode()?.getText().replace(/^['"]|['"]$/g, '') ?? element.getName();
      const shape = this.shape(value);
      if (!(name in shape.properties)) return undefined;
      return { schema: clone(shape.properties[name]), optional: !shape.required.includes(name) };
    } finally {
      this.stack.delete(key);
    }
  }

  // ---------------------------------------------------------------------------------
  // Calls: z.factory(...), schema.method(...), userFactory(schema)
  // ---------------------------------------------------------------------------------
  private convertCall(node: CallExpression): Converted {
    const callee = unwrapExpression(node.getExpression());
    const args = node.getArguments();

    if (Node.isPropertyAccessExpression(callee)) {
      const name = callee.getName();
      const receiver = unwrapExpression(callee.getExpression());
      if (isZodNamespace(receiver)) {
        const viaIso = Node.isPropertyAccessExpression(receiver) && receiver.getName() === 'iso';
        return this.factory(viaIso && name === 'date' ? 'isoDate' : name, args, node);
      }
      if (DRIZZLE_FACTORIES.has(name) && !looksLikeSchemaReceiver(receiver)) return this.drizzle(node, args[1]);
      // Static methods on a user object (e.g. `schemas.make(User)`) vs. methods on a schema
      const receiverDecl = resolveDeclaration(callee);
      if (receiverDecl && isFunctionDeclarationLike(receiverDecl) && !looksLikeSchemaReceiver(receiver)) {
        return this.invoke(receiverDecl, args, node);
      }
      return this.method(name, this.convert(receiver), args, node);
    }

    if (Node.isIdentifier(callee)) {
      const info = getImportInfo(callee);
      if (info && isZodModule(info.module) && info.importedName !== 'default' && info.importedName !== '*') {
        return this.factory(info.importedName, args, node);
      }
      const decl = resolveDeclaration(callee);
      if (decl && isFunctionDeclarationLike(decl)) return this.invoke(decl, args, node);
      if (getCalleeNames(callee).some(n => DRIZZLE_FACTORIES.has(n))) return this.drizzle(node, args[1]);
    }

    // A schema built by library code we cannot read (or any other call): use its TypeScript type
    return this.fromType(node, `Unsupported schema call: ${truncate(node.getText())}`);
  }

  /**
   * drizzle-zod: `createInsertSchema(table, { name: (s) => s.min(3), bio: z.string().max(200) })`.
   * The column shape comes from TypeScript; the refinement object is user code and is read statically.
   */
  private drizzle(node: CallExpression, refinementsNode: Node | undefined): Converted {
    const base = this.fromType(node, `Could not determine the columns of ${truncate(node.getText())}`);
    const refinements = refinementsNode ? unwrapExpression(refinementsNode) : undefined;
    if (!refinements || !Node.isObjectLiteralExpression(refinements) || !base.schema?.properties) return base;

    const properties: Record<string, any> = { ...base.schema.properties };
    let required: string[] = [...(base.schema.required ?? [])];

    for (const prop of refinements.getProperties()) {
      const name = getPropertyName(prop);
      if (name === undefined || !(name in properties)) continue;
      const init = Node.isPropertyAssignment(prop)
        ? unwrapExpression(prop.getInitializerOrThrow())
        : Node.isShorthandPropertyAssignment(prop) ? prop.getNameNode()
        : Node.isMethodDeclaration(prop) ? prop : undefined;
      if (!init || Node.isObjectLiteralExpression(init)) continue; // nested JSON-column refinements are not supported

      const column: Converted = { schema: properties[name], optional: !required.includes(name) };
      let result: Converted;
      if (Node.isArrowFunction(init) || Node.isFunctionExpression(init) || Node.isMethodDeclaration(init)) {
        // Refinement callback: receives the column schema; drizzle-zod re-applies nullable/optional afterwards
        result = this.withBinding(init.getParameters()[0], column, () => this.convert(getReturnExpression(init)));
        if (column.schema?.nullable && !result.schema?.nullable) result = { ...result, schema: makeNullable(result.schema) };
        result = { ...result, optional: result.optional || column.optional };
      } else {
        // A schema given directly replaces the column as-is
        result = this.convert(init);
      }
      properties[name] = result.schema;
      required = result.optional ? required.filter(r => r !== name) : required.includes(name) ? required : [...required, name];
    }
    return { schema: buildObject(properties, required, base.schema.additionalProperties), optional: base.optional };
  }

  private withBinding<T>(param: Node | undefined, value: Converted, fn: () => T): T {
    if (!param) return fn();
    const key = nodeKey(param);
    const previous = this.bindings.get(key);
    this.bindings.set(key, value);
    try {
      return fn();
    } finally {
      if (previous) this.bindings.set(key, previous);
      else this.bindings.delete(key);
    }
  }

  /** Fallback: document a schema from its TypeScript output type when its source cannot be read. */
  private fromType(node: Node, reason: string): Converted {
    const output = schemaOutputType(node);
    if (output) {
      try {
        const schema = typeToSchema(output.type, node);
        if (schema && Object.keys(schema).length) {
          this.note(node, `Schema "${truncate(node.getText(), 60)}" was documented from its TypeScript type; constraints added at runtime (e.g. min/max, formats) are not included`);
          return { schema, optional: output.optional };
        }
      } catch {
        // fall through to the warning
      }
    }
    this.warn(node, reason);
    return { schema: {}, optional: false };
  }

  /** Inline a user-defined schema factory, e.g. `const paginated = <T>(item: T) => z.object({ items: z.array(item) })` */
  private invoke(decl: Node, args: Node[], callNode: Node): Converted {
    const fn = Node.isVariableDeclaration(decl) ? unwrapExpression(decl.getInitializer()!) : decl;
    if (!(Node.isArrowFunction(fn) || Node.isFunctionExpression(fn) || Node.isFunctionDeclaration(fn) || Node.isMethodDeclaration(fn))) {
      return this.fromType(callNode, `Unsupported schema call: ${truncate(callNode.getText())}`);
    }
    const returnExpr = getReturnExpression(fn);
    if (!returnExpr) {
      return this.fromType(callNode, `Could not find the returned schema of ${truncate(callNode.getText())}`);
    }
    return this.withArguments(fn, args, callNode, () => this.convert(returnExpr)) ?? { schema: {}, optional: false };
  }

  /**
   * Runs `read` with the parameters of `fn` standing for the arguments it is called with. Undefined when this call is
   * already being read, i.e. the factory calls itself.
   */
  private withArguments<T>(fn: Node & { getParameters(): ParameterDeclaration[] }, args: Node[], call: Node, read: () => T): T | undefined {
    const callKey = `call:${nodeKey(call)}:${call.getEnd()}`;
    if (this.stack.has(callKey)) return undefined;

    const values = this.argumentValues(fn, args);
    const saved = values.map(([key]) => [key, this.bindings.get(key)] as const);
    values.forEach(this.bind);
    this.stack.add(callKey);
    try {
      return read();
    } finally {
      this.stack.delete(callKey);
      saved.forEach(this.bind);
    }
  }

  /** Lets the parameters of a function stand for the arguments it is called with, for as long as this converter is used. */
  enter(fn: Node, args: Node[]): void {
    if (hasParameters(fn)) this.argumentValues(fn, args).forEach(this.bind);
  }

  private readonly bind = ([key, value]: readonly [string, Node | Converted | undefined]): void => {
    if (value) this.bindings.set(key, value);
    else this.bindings.delete(key);
  };

  /** Arguments are resolved before any is bound: they can refer to the same parameters (`page(page(item))`) */
  private argumentValues(fn: { getParameters(): ParameterDeclaration[] }, args: Node[]): Array<[string, Node | Converted | undefined]> {
    const values: Array<[string, Node | Converted | undefined]> = [];
    fn.getParameters().forEach((param, i) => {
      const arg = args[i] ?? param.getInitializer();
      const pattern = param.getNameNode();
      if (Node.isObjectBindingPattern(pattern)) {
        // `({ keys, max = 100 }) => ...`
        const options = arg && this.argumentFor(arg);
        for (const element of pattern.getElements()) {
          const name = element.getPropertyNameNode()?.getText() ?? element.getName();
          const option = options && this.optionOf(options, name);
          // The default only applies when the option is certainly left out
          values.push([nodeKey(element), option === UNKNOWN ? undefined : this.valueOf(option) ?? element.getInitializer()]);
        }
      } else {
        values.push([nodeKey(param), this.valueOf(arg)]);
      }
    });
    return values;
  }

  /** What an argument stands for right now: itself, or the value of the parameter it passes on. */
  private valueOf(arg: Node | undefined): Node | Converted | undefined {
    if (!arg) return undefined;
    const node = this.argumentFor(arg);
    const decl = Node.isIdentifier(node) ? resolveDeclaration(node) : undefined;
    return (decl && this.bindings.get(nodeKey(decl))) ?? node;
  }

  /** The value of an option, undefined when it is not given, or UNKNOWN when it may come from an object that is not read. */
  private optionOf(options: Node, name: string): Node | typeof UNKNOWN | undefined {
    let object = options;
    if (object.getText() === 'undefined') return undefined;
    if (Node.isIdentifier(object)) object = unwrapExpression(getValueExpression(resolveDeclaration(object)) ?? object);
    if (!Node.isObjectLiteralExpression(object)) return UNKNOWN;
    // The last one wins: `{ ...defaults, max: 5 }`
    for (const prop of object.getProperties().reverse()) {
      if (Node.isSpreadAssignment(prop)) return UNKNOWN;
      if (getPropertyName(prop) !== name) continue;
      if (Node.isPropertyAssignment(prop)) return prop.getInitializer();
      return Node.isShorthandPropertyAssignment(prop) ? prop.getNameNode() : UNKNOWN;
    }
    return undefined;
  }

  /** The argument a factory parameter stands for (`keys` in `z.enum(keys)`, `options.keys`), or the node itself. */
  private argumentFor(raw: Node): Node {
    let node = unwrapExpression(raw);
    for (let i = 0; i < 10; i++) {
      let bound: Node | undefined;
      if (Node.isIdentifier(node)) {
        const decl = resolveDeclaration(node);
        bound = decl && this.boundNode(decl);
      } else if (Node.isPropertyAccessExpression(node)) {
        const receiver = unwrapExpression(node.getExpression());
        const options = Node.isIdentifier(receiver) ? this.argumentFor(receiver) : receiver;
        const option = options !== receiver ? this.optionOf(options, node.getName()) : undefined;
        bound = option === UNKNOWN ? undefined : option;
      }
      if (!bound) break;
      node = unwrapExpression(bound);
    }
    return node;
  }

  private readonly boundNode = (parameter: Node): Node | undefined => {
    const bound = this.bindings.get(nodeKey(parameter));
    return bound instanceof Node ? bound : undefined;
  };

  private evaluate(node: Node | undefined): ReturnType<typeof evaluateStatic> {
    return evaluateStatic(node, this.boundNode);
  }

  private factory(name: string, args: Node[], node: Node): Converted {
    const ok = (schema: any, optional = false): Converted => ({ schema, optional });

    switch (name) {
      case 'string':
      case 'templateLiteral':
        return ok({ type: 'string' });
      case 'number':
      case 'float32':
      case 'float64':
        return ok({ type: 'number' });
      case 'int':
      case 'int32':
      case 'uint32':
        return ok({ type: 'integer', ...(name === 'int32' ? { format: 'int32' } : {}) });
      case 'bigint':
      case 'int64':
      case 'uint64':
        return ok({ type: 'integer', format: 'int64' });
      case 'boolean':
      case 'stringbool':
        return ok({ type: 'boolean' });
      case 'date':
        return ok({ type: 'string', format: 'date-time' });
      case 'isoDate':
        return ok({ type: 'string', format: 'date' });
      case 'null':
        return ok({ ...NULL_SCHEMA });
      case 'undefined':
      case 'void':
        return ok({}, true);
      case 'any':
      case 'unknown':
      case 'custom':
      case 'json':
      case 'function':
      case 'symbol':
        return ok({});
      case 'never':
        return ok({ not: {} });
      case 'nan':
        return ok({ type: 'number' });
      case 'file':
        return ok({ type: 'string', format: 'binary' });
      case 'literal':
        return ok(literalSchema(args[0] ? this.evaluate(args[0]) : undefined, args[0], this));
      case 'enum':
      case 'nativeEnum':
        return ok(this.enumSchema(args[0]));
      case 'object':
      case 'strictObject':
      case 'looseObject': {
        const shape = this.shape(args[0]);
        const schema: any = { type: 'object', properties: shape.properties };
        if (shape.required.length) schema.required = shape.required;
        if (name === 'strictObject') schema.additionalProperties = false;
        return ok(schema);
      }
      case 'array':
        return ok({ type: 'array', items: this.convert(args[0]).schema });
      case 'set':
        return ok({ type: 'array', items: this.convert(args[0]).schema, uniqueItems: true });
      case 'tuple':
        return ok(this.tupleSchema(args[0], args[1]));
      case 'record':
      case 'partialRecord':
      case 'looseRecord':
      case 'map': {
        const valueNode = args.length >= 2 ? args[1] : args[0];
        return ok({ type: 'object', additionalProperties: valueNode ? this.convert(valueNode).schema : {} });
      }
      case 'union':
      case 'xor': {
        const options = this.listOf(args[0]);
        return ok(unionOf(options));
      }
      case 'discriminatedUnion': {
        // Zod 3: (key, [options]) ; Zod 4: (key, [options]) or ([options]) with inferred key
        const key = evaluateStaticString(args[0], this.boundNode);
        const options = this.listOf(key !== undefined ? args[1] : args[0]);
        const schema: any = { oneOf: options };
        if (key && options.length && options.every(o => typeof o.$ref === 'string')) {
          schema.discriminator = { propertyName: key };
        }
        return ok(schema);
      }
      case 'intersection':
        return ok(mergeAllOf([this.convert(args[0]).schema, this.convert(args[1]).schema], this.ctx.registry));
      case 'lazy':
      case 'promise':
        return this.convert(args[0]);
      case 'optional':
        return { schema: this.convert(args[0]).schema, optional: true };
      case 'nullable':
        return ok(makeNullable(this.convert(args[0]).schema));
      case 'nullish':
        return ok(makeNullable(this.convert(args[0]).schema), true);
      case 'preprocess':
        return this.convert(args[1]);
      case 'pipe':
        return this.convert(args[0]);
      case 'instanceof': {
        const cls = args[0]?.getText();
        if (cls === 'File' || cls === 'Blob' || cls === 'Buffer' || cls === 'Uint8Array') return ok({ type: 'string', format: 'binary' });
        if (cls === 'Date') return ok({ type: 'string', format: 'date-time' });
        return ok({});
      }
      default:
        if (STRING_FORMATS[name]) return ok({ type: 'string', format: STRING_FORMATS[name] });
        return this.fromType(node, `Unsupported Zod factory z.${name}()`);
    }
  }

  private method(name: string, base: Converted, args: Node[], node: Node): Converted {
    const schema = base.schema;
    const resolved = this.ctx.registry ? this.ctx.registry.deref(schema) : schema;
    const type = resolved?.type;
    const firstNumber = () => evaluateStaticNumber(args[0], this.boundNode);

    switch (name) {
      case 'optional':
        return { schema, optional: true };
      case 'exactOptional':
        return { schema, optional: true };
      case 'nullable':
        return { schema: makeNullable(schema), optional: base.optional };
      case 'nullish':
        return { schema: makeNullable(schema), optional: true };
      case 'unwrap':
      case 'removeDefault':
      case 'nonoptional':
        return { schema, optional: false };
      case 'default':
      case 'prefault': {
        const value = args[0] ? this.evaluate(args[0]) : undefined;
        return { schema: value === undefined ? schema : withKeyword(schema, { default: value }), optional: true };
      }
      case 'describe': {
        const description = evaluateStaticString(args[0], this.boundNode);
        return { schema: description ? withKeyword(schema, { description }) : schema, optional: base.optional };
      }
      case 'meta':
      case 'openapi': {
        const metaArg = name === 'openapi' && evaluateStaticString(args[0], this.boundNode) !== undefined ? args[1] : args[0];
        const meta = metaArg ? this.evaluate(metaArg) : undefined;
        if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
          const picked: any = {};
          for (const k of ['description', 'example', 'examples', 'title', 'deprecated', 'format'] as const) {
            if (meta[k] !== undefined) picked[k] = meta[k];
          }
          if (Array.isArray(picked.examples)) {
            if (picked.example === undefined && picked.examples.length) picked.example = picked.examples[0];
            delete picked.examples;
          } else if (picked.examples !== undefined) {
            delete picked.examples;
          }
          return { schema: Object.keys(picked).length ? withKeyword(schema, picked) : schema, optional: base.optional };
        }
        return base;
      }
      case 'array':
        return { schema: { type: 'array', items: schema }, optional: false };
      case 'or':
        return { schema: unionOf([schema, this.convert(args[0]).schema]), optional: base.optional };
      case 'and':
        return { schema: mergeAllOf([schema, this.convert(args[0]).schema], this.ctx.registry), optional: base.optional };
      case 'element':
        return { schema: resolved?.items ?? {}, optional: false };
      case 'keyof': {
        const obj = this.objectOf(schema);
        return { schema: { type: 'string', enum: obj ? Object.keys(obj.properties) : [] }, optional: false };
      }

      // ----- objects -----
      case 'extend':
      case 'safeExtend':
      case 'augment': {
        const obj = this.objectOf(schema);
        const ext = this.shape(args[0]);
        if (!obj) return { schema: mergeAllOf([schema, buildObject(ext.properties, ext.required)], this.ctx.registry), optional: base.optional };
        addFields(obj, ext);
        return { schema: buildObject(obj.properties, obj.required, obj.additionalProperties), optional: base.optional };
      }
      case 'merge': {
        const obj = this.objectOf(schema);
        const other = this.objectOf(this.convert(args[0]).schema);
        if (!obj || !other) {
          return { schema: mergeAllOf([schema, this.convert(args[0]).schema], this.ctx.registry), optional: base.optional };
        }
        const properties = { ...obj.properties, ...other.properties };
        const required = uniq([...obj.required.filter(r => !(r in other.properties)), ...other.required]);
        return { schema: buildObject(properties, required, other.additionalProperties ?? obj.additionalProperties), optional: base.optional };
      }
      case 'pick':
      case 'omit': {
        const obj = this.objectOf(schema);
        const mask = maskKeys(args[0]);
        if (!obj || !mask) {
          this.warn(node, `Could not apply .${name}() statically`);
          return base;
        }
        const keep = (k: string) => (name === 'pick' ? mask.includes(k) : !mask.includes(k));
        const properties = Object.fromEntries(Object.entries(obj.properties).filter(([k]) => keep(k)));
        return { schema: buildObject(properties, obj.required.filter(keep), obj.additionalProperties), optional: base.optional };
      }
      case 'partial':
      case 'deepPartial':
      case 'required': {
        const obj = this.objectOf(schema);
        if (!obj) return base;
        const mask = args[0] ? maskKeys(args[0]) : undefined;
        const keys = Object.keys(obj.properties);
        const affected = mask ?? keys;
        let required: string[];
        if (name === 'required') required = uniq([...obj.required, ...affected.filter(k => keys.includes(k))]);
        else required = obj.required.filter(r => !affected.includes(r));
        return { schema: buildObject(obj.properties, required, obj.additionalProperties), optional: base.optional };
      }
      case 'strict':
      case 'passthrough':
      case 'loose':
      case 'catchall': {
        const obj = this.objectOf(schema);
        if (!obj) return base;
        const additional = name === 'strict' ? false : name === 'catchall' ? this.convert(args[0]).schema : true;
        return { schema: buildObject(obj.properties, obj.required, additional), optional: base.optional };
      }

      // ----- numbers -----
      case 'int':
      case 'safe':
        return name === 'int' ? { schema: withKeyword(schema, { type: 'integer' }), optional: base.optional } : base;
      case 'positive':
        return { schema: withKeyword(schema, { minimum: 0, exclusiveMinimum: true }), optional: base.optional };
      case 'nonnegative':
        return { schema: withKeyword(schema, { minimum: 0 }), optional: base.optional };
      case 'negative':
        return { schema: withKeyword(schema, { maximum: 0, exclusiveMaximum: true }), optional: base.optional };
      case 'nonpositive':
        return { schema: withKeyword(schema, { maximum: 0 }), optional: base.optional };
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
      case 'min':
      case 'max':
      case 'length':
      case 'size': {
        const value = firstNumber();
        if (value === undefined) return base;
        return { schema: applyBound(schema, type, name, value), optional: base.optional };
      }
      case 'nonempty':
        return { schema: applyBound(schema, type, 'min', 1), optional: base.optional };
      case 'multipleOf':
      case 'step': {
        const value = firstNumber();
        return value === undefined ? base : { schema: withKeyword(schema, { multipleOf: value }), optional: base.optional };
      }

      // ----- strings -----
      case 'regex': {
        const raw = args[0];
        const text = raw && Node.isRegularExpressionLiteral(raw) ? raw.getLiteralValue().source : evaluateStaticString(raw, this.boundNode);
        return text ? { schema: withKeyword(schema, { pattern: text }), optional: base.optional } : base;
      }
      case 'startsWith':
      case 'endsWith':
      case 'includes': {
        const text = evaluateStaticString(args[0], this.boundNode);
        if (!text || type !== 'string') return base;
        const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = name === 'startsWith' ? `^${escaped}` : name === 'endsWith' ? `${escaped}$` : escaped;
        return { schema: withKeyword(schema, { pattern }), optional: base.optional };
      }
      default:
        if (STRING_FORMATS[name] && (type === 'string' || type === undefined)) {
          return { schema: withKeyword(schema, { type: 'string', format: STRING_FORMATS[name] }), optional: base.optional };
        }
        if (PASSTHROUGH_METHODS.has(name)) return base;
        // Unknown method (custom plugin, etc.): keep the base schema, it is the best approximation.
        return base;
    }
  }

  // ---------------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------------

  /** Converts a z.object() shape argument (object literal, identifier pointing to one, spreads, getters). */
  shape(raw: Node | undefined, depth = 0): Shape {
    const properties: Record<string, any> = {};
    const required: string[] = [];
    const conditional = new Map<string, boolean>();
    if (!raw || depth > 10) return { properties, required };
    const node = this.argumentFor(raw);

    // `...(admin ? { role } : {})`, `...(admin && { role })`
    if (Node.isConditionalExpression(node)) {
      return this.conditionalShape(node.getCondition(), node.getWhenTrue(), node.getWhenFalse(), depth);
    }
    if (Node.isBinaryExpression(node) && node.getOperatorToken().getKind() === SyntaxKind.AmpersandAmpersandToken) {
      return this.conditionalShape(node.getLeft(), node.getRight(), undefined, depth);
    }
    if (/^(undefined|null|false)$/.test(node.getText())) return { properties, required };

    if (Node.isCallExpression(node)) {
      // `...listQueryFields(['date'])`: a function that returns the fields
      const fields = this.shapeOfCall(node, depth);
      if (fields) return fields;
    }

    if (Node.isIdentifier(node) || Node.isPropertyAccessExpression(node)) {
      // `.shape` of another schema, or a variable holding a plain shape object
      if (Node.isPropertyAccessExpression(node) && node.getName() === 'shape') {
        const obj = this.objectOf(this.convert(node.getExpression()).schema);
        return obj ? { properties: { ...obj.properties }, required: [...obj.required] } : { properties, required };
      }
      const value = getValueExpression(resolveDeclaration(node));
      const target = value && unwrapExpression(value);
      if (target && Node.isObjectLiteralExpression(target)) return this.shape(target, depth + 1);
      const fields = target && Node.isCallExpression(target) ? this.shapeOfCall(target, depth) : undefined;
      if (fields) return fields;
      // Maybe a full schema was passed (e.g. `.extend(OtherSchema)` misuse, or `.merge`)
      const obj = this.objectOf(this.convert(node).schema);
      return obj ? { properties: { ...obj.properties }, required: [...obj.required] } : { properties, required };
    }

    if (!Node.isObjectLiteralExpression(node)) {
      this.warn(node, `Unsupported object shape: ${truncate(node.getText())}`);
      return { properties, required };
    }

    for (const prop of node.getProperties()) {
      if (Node.isSpreadAssignment(prop)) {
        addFields({ properties, required, conditional }, this.shape(prop.getExpression(), depth + 1));
        continue;
      }
      const name = getPropertyName(prop);
      if (name === undefined) {
        this.warn(prop, `Could not determine property name: ${truncate(prop.getText())}`);
        continue;
      }
      let converted: Converted;
      if (Node.isPropertyAssignment(prop)) converted = this.convert(prop.getInitializer());
      else if (Node.isShorthandPropertyAssignment(prop)) converted = this.convert(prop.getNameNode());
      else if (Node.isGetAccessorDeclaration(prop)) converted = this.convert(getReturnExpression(prop));
      else continue;

      properties[name] = converted.schema;
      conditional.delete(name);
      const idx = required.indexOf(name);
      if (converted.optional) {
        if (idx >= 0) required.splice(idx, 1);
      } else if (idx < 0) {
        required.push(name);
      }
    }
    return { properties, required, conditional };
  }

  /** The branch that applies, or both when the condition is not known: a field only one of them has is optional. */
  private conditionalShape(condition: Node, whenTrue: Node, whenFalse: Node | undefined, depth: number): Shape {
    const known = this.evaluate(condition);
    if (known !== undefined) return this.shape(known ? whenTrue : whenFalse, depth + 1);

    const a = this.shape(whenTrue, depth + 1);
    const b = this.shape(whenFalse, depth + 1);
    const properties: Record<string, any> = {};
    const required: string[] = [];
    const conditional = new Map<string, boolean>();
    for (const name of Object.keys({ ...a.properties, ...b.properties })) {
      const sides = [a, b].filter(side => name in side.properties);
      properties[name] = sides.length === 2 ? eitherSchema(a.properties[name], b.properties[name]) : sides[0].properties[name];
      const requiredThen = sides.every(side => side.conditional?.get(name) ?? side.required.includes(name));
      if (sides.length < 2 || sides.some(side => side.conditional?.has(name))) conditional.set(name, requiredThen);
      else if (requiredThen) required.push(name);
    }
    return { properties, required, conditional };
  }

  /** The fields returned by a user function that returns a plain object of schemas; undefined for any other call. */
  private shapeOfCall(call: CallExpression, depth: number): Shape | undefined {
    const decl = depth > 10 ? undefined : resolveDeclaration(call.getExpression());
    if (!decl || !isFunctionDeclarationLike(decl)) return undefined;
    const fn = unwrapExpression(getValueExpression(decl) ?? decl);
    if (!(Node.isArrowFunction(fn) || Node.isFunctionExpression(fn) || Node.isFunctionDeclaration(fn) || Node.isMethodDeclaration(fn))) return undefined;
    const returned = getReturnExpression(fn);
    if (!returned) return undefined;
    return this.withArguments(fn, call.getArguments(), call, () => {
      let node = this.argumentFor(returned);
      if (Node.isIdentifier(node)) node = unwrapExpression(getValueExpression(resolveDeclaration(node)) ?? node);
      if (Node.isObjectLiteralExpression(node) || Node.isConditionalExpression(node)) return this.shape(node, depth + 1);
      return Node.isCallExpression(node) ? this.shapeOfCall(node, depth + 1) : undefined;
    });
  }

  objectOf(schema: any): { properties: Record<string, any>; required: string[]; additionalProperties?: any } | undefined {
    const resolved = this.ctx.registry ? this.ctx.registry.deref(schema) : schema;
    if (!resolved || typeof resolved !== 'object') return undefined;
    if (resolved.properties) {
      return {
        properties: { ...resolved.properties },
        required: [...(resolved.required ?? [])],
        additionalProperties: resolved.additionalProperties
      };
    }
    if (Array.isArray(resolved.allOf)) {
      const properties: Record<string, any> = {};
      const required: string[] = [];
      for (const part of resolved.allOf) {
        const obj = this.objectOf(part);
        if (!obj) return undefined;
        Object.assign(properties, obj.properties);
        required.push(...obj.required);
      }
      return { properties, required: uniq(required) };
    }
    if (resolved.type === 'object') return { properties: {}, required: [], additionalProperties: resolved.additionalProperties };
    return undefined;
  }

  private listOf(raw: Node | undefined): any[] {
    if (!raw) return [];
    const node = this.argumentFor(raw);
    if (Node.isArrayLiteralExpression(node)) return node.getElements().map(el => this.convert(el).schema);
    const value = getValueExpression(resolveDeclaration(node));
    if (value && Node.isArrayLiteralExpression(unwrapExpression(value))) return this.listOf(value);
    this.warn(node, `Unsupported list of schemas: ${truncate(node.getText())}`);
    return [];
  }

  private tupleSchema(itemsNode: Node | undefined, restNode: Node | undefined): any {
    const items = this.listOf(itemsNode);
    const distinct = uniqBy(items, i => JSON.stringify(i));
    const schema: any = { type: 'array' };
    schema.items = distinct.length === 1 ? distinct[0] : distinct.length === 0 ? {} : { anyOf: distinct };
    if (restNode) {
      const rest = this.convert(restNode).schema;
      schema.items = { anyOf: uniqBy([...distinct, rest], i => JSON.stringify(i)) };
    } else {
      schema.maxItems = items.length;
    }
    schema.minItems = items.length;
    return schema;
  }

  private enumSchema(raw: Node | undefined): any {
    if (!raw) return {};
    const node = this.argumentFor(raw);
    // TS enum declarations: z.nativeEnum(Role) / z.enum(Role)
    const decl = Node.isIdentifier(node) || Node.isPropertyAccessExpression(node) ? resolveDeclaration(node) : undefined;
    if (decl && Node.isEnumDeclaration(decl)) {
      const values = decl.getMembers().map(m => m.getValue()).filter(v => v !== undefined) as Array<string | number>;
      return enumOf(values);
    }
    const value = this.evaluate(node);
    if (Array.isArray(value)) return enumOf(value.filter(v => typeof v === 'string' || typeof v === 'number') as Array<string | number>);
    if (value && typeof value === 'object') {
      return enumOf(Object.values(value).filter(v => typeof v === 'string' || typeof v === 'number') as Array<string | number>);
    }
    this.warn(node, `Could not statically evaluate enum values: ${truncate(node.getText())}`);
    return { type: 'string' };
  }

  warn(node: Node, message: string): void {
    this.report('warning', node, message);
  }

  note(node: Node, message: string): void {
    this.report('info', node, message);
  }

  private report(level: 'warning' | 'info', node: Node, message: string): void {
    const diagnostics = this.ctx.diagnostics;
    if (!diagnostics) return;
    const loc = describeLocation(node);
    if (diagnostics.some(d => d.message === message && d.sourceFile === loc.sourceFile && d.sourceLine === loc.sourceLine)) return;
    diagnostics.push({ level, message, ...loc });
  }
}

// -------------------------------------------------------------------------------------
// Public API
// -------------------------------------------------------------------------------------

/**
 * Converts a Zod schema expression to an OpenAPI 3.0 schema object.
 * `typeChecker` is kept for backwards compatibility; symbol resolution uses the node's project.
 */
export function extractZodSchema(node: Node, _typeChecker?: TypeChecker, ctx: ZodExtractContext = {}): any {
  return new Converter(ctx).convert(node).schema;
}

/** Like extractZodSchema, but also reports whether the schema is optional (`.optional()`, `.default()`). */
export function extractZodSchemaWithMeta(
  node: Node,
  ctx: ZodExtractContext = {},
  /** The calls that lead to the function `node` is in, outermost first */
  calls: Array<{ fn: Node; args: Node[] }> = []
): { schema: any; optional: boolean } {
  const converter = new Converter(ctx);
  for (const { fn, args } of calls) converter.enter(fn, args);
  return converter.convert(node);
}

/** The fields of an object schema (also behind a `$ref`), or undefined when it is not an object. */
export function objectFields(schema: any, ctx: ZodExtractContext): { properties: Record<string, any>; required: string[] } | undefined {
  return new Converter(ctx).objectOf(schema);
}

/**
 * Returns the component name a schema expression will be registered under (if it is a reference to a
 * named, module-level schema), so callers can label anonymous usages.
 */
export function getSchemaName(node: Node): string | undefined {
  const target = unwrapExpression(node);
  if (Node.isIdentifier(target)) return target.getText();
  if (Node.isPropertyAccessExpression(target)) return target.getName();
  return undefined;
}

// -------------------------------------------------------------------------------------
// Utilities
// -------------------------------------------------------------------------------------

/**
 * The output type of a schema value, from its TypeScript type:
 * Zod 3 (`_output`), Zod 4 (`_zod.output`) or any Standard Schema (`~standard.types.output`).
 */
function schemaOutputType(node: Node): { type: Type; optional: boolean } | undefined {
  let type: Type;
  try {
    type = node.getType();
  } catch {
    return undefined;
  }
  if (type.isAny() || type.isUnknown()) return undefined;
  const prop = (t: Type | undefined, name: string): Type | undefined => {
    const symbol = t?.getProperty(name);
    return symbol ? symbol.getTypeAtLocation(node) : undefined;
  };
  let output = prop(type, '_output') ?? prop(prop(type, '_zod'), 'output');
  if (!output) output = prop(prop(prop(type, '~standard'), 'types')?.getNonNullableType(), 'output');
  if (!output || output.isAny() || output.isUnknown()) return undefined;
  const optional = output.isUnion() && output.getUnionTypes().some(u => u.isUndefined());
  return { type: output, optional };
}

function isZodModule(module: string): boolean {
  return /^zod(\/|$)/.test(module) || module === '@hono/zod-openapi' || module === 'zod-openapi';
}

function isZodNamespace(node: Node): boolean {
  if (Node.isIdentifier(node)) {
    const info = getImportInfo(node);
    if (info) {
      if (info.importedName === 'z') return true;
      return isZodModule(info.module) && (info.importedName === '*' || info.importedName === 'default' || info.importedName === 'zod');
    }
    return node.getText() === 'z';
  }
  if (Node.isPropertyAccessExpression(node)) {
    const name = node.getName();
    return (name === 'coerce' || name === 'iso' || name === 'string_format') && isZodNamespace(unwrapExpression(node.getExpression()));
  }
  return false;
}

function looksLikeSchemaReceiver(node: Node): boolean {
  // A call chain (`z.string().min(1)`) or zod namespace is always a schema receiver
  return Node.isCallExpression(node) || isZodNamespace(node);
}

/** A user-written function (with a body) that we can inline. Declarations from .d.ts files (e.g. Zod's own methods) are excluded. */
function hasParameters(fn: Node): fn is Node & { getParameters(): ParameterDeclaration[] } {
  return Node.isArrowFunction(fn) || Node.isFunctionExpression(fn) || Node.isFunctionDeclaration(fn) || Node.isMethodDeclaration(fn);
}

function isFunctionDeclarationLike(decl: Node): boolean {
  const sf = decl.getSourceFile();
  if (sf.isDeclarationFile() || sf.isInNodeModules()) return false;
  if (Node.isFunctionDeclaration(decl) || Node.isMethodDeclaration(decl)) return decl.hasBody();
  if (Node.isVariableDeclaration(decl) || Node.isPropertyAssignment(decl)) {
    const init = decl.getInitializer();
    if (!init) return false;
    const value = unwrapExpression(init);
    return Node.isArrowFunction(value) || Node.isFunctionExpression(value);
  }
  return false;
}

export function getReturnExpression(fn: Node): Node | undefined {
  if (Node.isArrowFunction(fn)) {
    const body = fn.getBody();
    if (!Node.isBlock(body)) return body;
    return findReturn(body);
  }
  if (Node.isFunctionExpression(fn) || Node.isFunctionDeclaration(fn) || Node.isMethodDeclaration(fn) || Node.isGetAccessorDeclaration(fn)) {
    const body = fn.getBody();
    return body && Node.isBlock(body) ? findReturn(body) : undefined;
  }
  return undefined;
}

function findReturn(block: Node): Node | undefined {
  const returns = block.getDescendantsOfKind(SyntaxKind.ReturnStatement).filter(r => {
    // Ignore returns of nested functions
    const owner = r.getFirstAncestor(a => Node.isArrowFunction(a) || Node.isFunctionExpression(a) || Node.isFunctionDeclaration(a) || Node.isMethodDeclaration(a) || Node.isGetAccessorDeclaration(a));
    return owner === block.getParent();
  });
  const last = returns[returns.length - 1];
  return last?.getExpression();
}

function getDeclName(decl: Node): string | undefined {
  if (Node.isVariableDeclaration(decl)) {
    const nameNode = decl.getNameNode();
    return Node.isIdentifier(nameNode) ? nameNode.getText() : undefined;
  }
  if (Node.isPropertyAssignment(decl)) return getPropertyName(decl);
  return undefined;
}

/** Zod's own way to name a schema: the `id` of a final `.meta({ id: 'SessionType' })`. */
function metaId(value: Node | undefined): string | undefined {
  const call = value && unwrapExpression(value);
  if (!call || !Node.isCallExpression(call)) return undefined;
  const callee = unwrapExpression(call.getExpression());
  const meta = call.getArguments()[0] && unwrapExpression(call.getArguments()[0]);
  if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== 'meta' || !meta || !Node.isObjectLiteralExpression(meta)) return undefined;
  const id = meta.getProperty('id');
  return id && Node.isPropertyAssignment(id) ? evaluateStaticString(id.getInitializer()) || undefined : undefined;
}

function isModuleLevel(decl: Node): boolean {
  // Declarations inside functions may depend on parameters: never cache/register them.
  return !decl.getFirstAncestor(a =>
    Node.isArrowFunction(a) || Node.isFunctionExpression(a) || Node.isFunctionDeclaration(a) || Node.isMethodDeclaration(a)
  );
}

function ref(name: string): any {
  return { $ref: `#/components/schemas/${name}` };
}

function isComponentWorthy(schema: any): boolean {
  if (!schema || typeof schema !== 'object' || schema.$ref) return false;
  if (schema.type === 'object' || schema.properties || schema.allOf || schema.oneOf || schema.anyOf) return true;
  return Array.isArray(schema.enum) && schema.enum.length > 1;
}

/** Adds keywords to a schema; `$ref` siblings are ignored in OpenAPI 3.0 so wrap those in allOf. */
function withKeyword(schema: any, extra: Record<string, any>): any {
  if (schema && typeof schema.$ref === 'string') {
    if ('type' in extra || 'format' in extra) return schema; // cannot change the type of a referenced schema
    return { allOf: [schema], ...extra };
  }
  return { ...schema, ...extra };
}

function applyBound(schema: any, type: string | undefined, kind: string, value: number): any {
  const extra: Record<string, any> = {};
  if (type === 'string') {
    if (kind === 'min' || kind === 'gte') extra.minLength = value;
    else if (kind === 'max' || kind === 'lte') extra.maxLength = value;
    else if (kind === 'length') { extra.minLength = value; extra.maxLength = value; }
  } else if (type === 'array') {
    if (kind === 'min' || kind === 'gte') extra.minItems = value;
    else if (kind === 'max' || kind === 'lte') extra.maxItems = value;
    else if (kind === 'length' || kind === 'size') { extra.minItems = value; extra.maxItems = value; }
  } else if (type === 'number' || type === 'integer') {
    if (kind === 'min' || kind === 'gte') extra.minimum = value;
    else if (kind === 'max' || kind === 'lte') extra.maximum = value;
    else if (kind === 'gt') { extra.minimum = value; extra.exclusiveMinimum = true; }
    else if (kind === 'lt') { extra.maximum = value; extra.exclusiveMaximum = true; }
  } else if (type === 'object' && (kind === 'min' || kind === 'max')) {
    extra[kind === 'min' ? 'minProperties' : 'maxProperties'] = value;
  }
  return Object.keys(extra).length ? withKeyword(schema, extra) : schema;
}

function literalSchema(value: unknown, node: Node | undefined, converter: Converter): any {
  if (Array.isArray(value)) return enumOf(value as any[]);
  if (value === null) return { ...NULL_SCHEMA };
  if (typeof value === 'string') return { type: 'string', enum: [value] };
  if (typeof value === 'number') return { type: Number.isInteger(value) ? 'integer' : 'number', enum: [value] };
  if (typeof value === 'boolean') return { type: 'boolean', enum: [value] };
  if (node) converter.warn(node, `Could not statically evaluate literal: ${truncate(node.getText())}`);
  return {};
}

function enumOf(values: Array<string | number | boolean | null>): any {
  const unique = [...new Set(values)];
  const types = new Set(unique.map(v => (v === null ? 'null' : typeof v)));
  const schema: any = { enum: unique };
  if (types.size === 1) {
    const t = [...types][0];
    if (t === 'string' || t === 'boolean') schema.type = t;
    if (t === 'number') schema.type = unique.every(v => Number.isInteger(v)) ? 'integer' : 'number';
  }
  return schema;
}

function buildObject(properties: Record<string, any>, required: string[], additionalProperties?: any): any {
  const schema: any = { type: 'object', properties };
  if (required.length) schema.required = required;
  if (additionalProperties !== undefined) schema.additionalProperties = additionalProperties;
  return schema;
}

/** Adds the fields of a spread or of `.extend()` to an object, in place. */
function addFields(target: Shape, added: Shape): void {
  const { properties, required, conditional } = target;
  for (const [field, schema] of Object.entries(added.properties)) {
    const idx = required.indexOf(field);
    const requiredThen = added.conditional?.get(field);
    if (requiredThen === undefined) {
      properties[field] = schema;
      conditional?.delete(field);
      if (!added.required.includes(field)) {
        if (idx >= 0) required.splice(idx, 1);
      } else if (idx < 0) required.push(field);
    } else if (field in properties) {
      // The earlier field stays when the condition does not apply
      properties[field] = eitherSchema(properties[field], schema);
      if (idx >= 0 && !requiredThen) required.splice(idx, 1);
      if (conditional?.has(field)) conditional.set(field, conditional.get(field)! && requiredThen);
    } else {
      properties[field] = schema;
      conditional?.set(field, requiredThen);
    }
  }
}

function mergeAllOf(parts: any[], registry?: SchemaRegistry): any {
  // Flatten into a single object when every part is a plain object schema
  const resolved = parts.map(p => (registry ? registry.deref(p) : p));
  if (resolved.every(p => p && p.type === 'object' && p.properties && !p.$ref)) {
    const properties: Record<string, any> = {};
    const required: string[] = [];
    for (const p of resolved) {
      Object.assign(properties, p.properties);
      required.push(...(p.required ?? []));
    }
    return buildObject(properties, uniq(required));
  }
  return { allOf: parts };
}

function maskKeys(raw: Node | undefined): string[] | undefined {
  if (!raw) return undefined;
  const node = unwrapExpression(raw);
  if (Node.isObjectLiteralExpression(node)) {
    const keys: string[] = [];
    for (const prop of node.getProperties()) {
      const name = getPropertyName(prop);
      if (name !== undefined) keys.push(name);
    }
    return keys;
  }
  const value = evaluateStatic(node);
  if (value && typeof value === 'object' && !Array.isArray(value)) return Object.keys(value).filter(k => (value as any)[k]);
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  return undefined;
}

function uniq<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function uniqBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter(item => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function truncate(text: string, max = 80): string {
  const single = text.replace(/\s+/g, ' ');
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}
