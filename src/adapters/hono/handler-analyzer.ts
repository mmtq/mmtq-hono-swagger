import { Node, SyntaxKind } from 'ts-morph';
import type { CallExpression, ObjectLiteralExpression, Type } from 'ts-morph';
import type { IRResponse, SecurityRequirement } from '../../core/ir';
import { extractZodSchemaWithMeta, getSchemaName } from '../../core/zod-extractor';
import type { ZodExtractContext } from '../../core/zod-extractor';
import { typeToSchema, literalValuesOfType } from '../../core/type-to-schema';
import { contentTypeSchema } from '../../core/content-type';
import {
  unwrapExpression,
  resolveDeclaration,
  getValueExpression,
  getImportInfo,
  getCalleeNames,
  evaluateStatic,
  evaluateStaticString,
  getPropertyName,
  nodeKey,
  isFunctionLike,
  resolveFunction,
  statusesPassedTo,
  STATUS_NAMES
} from '../../core/ast-utils';
import { extractValidator } from './validator-extractor';
import type { ExtractedValidator } from './validator-extractor';
import type { SecurityResolver } from '../../core/security';
import { collectInputs } from './input-extractor';
import type { HandlerInputs } from './input-extractor';

export interface HandlerAnalysisOptions {
  zod: ZodExtractContext;
  validatorNames?: string[];
  /** Infer response schemas from `c.json(data)` using TypeScript types. Default true. */
  inferResponses?: boolean;
  /** Names of the typed() response helper. Default ['typed']. */
  typedHelperNames?: string[];
  security?: SecurityResolver;
}

export interface HandlerAnalysis {
  validators: ExtractedValidator[];
  responses: IRResponse[];
  /** Errors the handler (or the functions it calls) can throw, e.g. `throw new NotFoundError()`. */
  thrown?: ThrownError[];
  /** Security enforced by route-level middleware (e.g. `app.get('/me', requireAuth, handler)`) */
  security?: SecurityRequirement[];
  /** A validator hook answers failed validation itself, so the generic 400 is not what the API sends. */
  validationHandled?: boolean;
  /** Inputs read from the context and checked with Zod, without a validator. */
  inputs?: HandlerInputs[];
}

/** An error thrown with a known HTTP status. Turned into responses using the app's `onError` handler. */
export interface ThrownError {
  statuses: number[];
  /** Hono's HTTPException (or a subclass): without `onError` Hono answers with its message as text. */
  httpException: boolean;
  message?: string;
  className: string;
}

/** A response produced by an `app.onError` handler. `statuses: 'any'` = the status comes from the error. */
export interface ErrorHandlerResponse {
  statuses: number[] | 'any';
  response: IRResponse;
}

/** A response, with the context method that sent it when its type does not show the content type. */
interface FoundResponse extends IRResponse {
  sentWith?: 'text' | 'body';
}

interface HandlerItem {
  /** The node passed to the route (or produced by expanding it). Used for name-based matching. */
  origin: Node;
  /** The resolved implementation (function, call expression, ...). */
  node: Node;
}

/** Analyzes the handler/middleware arguments of a route registration. */
export function analyzeHandlers(args: Node[], options: HandlerAnalysisOptions): HandlerAnalysis {
  const result: HandlerAnalysis = { validators: [], responses: [], thrown: [] };
  const items: HandlerItem[] = [];
  for (const arg of args) expandHandler(arg, arg, items, 0);

  for (const item of items) {
    if (!result.security && options.security) {
      const sec = options.security.resolve(item.origin) ?? (item.node !== item.origin ? options.security.resolve(item.node) : undefined);
      if (sec) result.security = sec;
    }
    const node = unwrapExpression(item.node);
    if (Node.isCallExpression(node)) {
      const validator = extractValidator(node, { zod: options.zod, validatorNames: options.validatorNames });
      if (validator) {
        result.validators.push(validator);
        const hook = validator.hook ? unwrapExpression(validator.hook) : undefined;
        const hookFn = hook && (isFunctionLike(hook) ? hook : resolveFunction(hook));
        let handled = false;
        if (hookFn) {
          // The hook is `(result, c) => ...`: the context is its second parameter
          const answers = collectResponses(hookFn, options, 1);
          const thrown = collectThrownErrors(hookFn);
          result.responses.push(...answers);
          result.thrown!.push(...thrown);
          handled = answers.length > 0 || thrown.length > 0;
        }
        // The generic 400 stays unless every validator on the route answers its failures itself
        result.validationHandled = (result.validationHandled ?? true) && handled;
      }
      continue;
    }
    if (isFunctionLike(node)) {
      result.responses.push(...collectResponses(node, options));
      result.thrown!.push(...collectThrownErrors(node));
      (result.inputs ??= []).push(collectInputs(node, options.zod));
    }
  }
  return result;
}

function expandHandler(origin: Node, raw: Node, out: HandlerItem[], depth: number): void {
  if (depth > 6) return;
  const node = unwrapExpression(raw);

  if (Node.isSpreadElement(node)) return expandHandler(origin, node.getExpression(), out, depth + 1);
  if (Node.isArrayLiteralExpression(node)) {
    for (const el of node.getElements()) expandHandler(el, el, out, depth + 1);
    return;
  }
  if (isFunctionLike(node)) {
    out.push({ origin, node });
    return;
  }
  if (Node.isCallExpression(node)) {
    const names = getCalleeNames(node.getExpression());
    if (names.some(n => n === 'createHandlers' || n.endsWith('.createHandlers'))) {
      for (const arg of node.getArguments()) expandHandler(arg, arg, out, depth + 1);
      return;
    }
    if (names.some(n => n === 'createMiddleware' || n.endsWith('.createMiddleware'))) {
      const [fn] = node.getArguments();
      out.push({ origin, node: fn ? unwrapExpression(fn) : node });
      return;
    }
    out.push({ origin, node });
    return;
  }
  if (Node.isIdentifier(node) || Node.isPropertyAccessExpression(node)) {
    const decl = resolveDeclaration(node);
    if (!decl) {
      out.push({ origin, node });
      return;
    }
    if (Node.isFunctionDeclaration(decl) || Node.isMethodDeclaration(decl)) {
      out.push({ origin, node: decl });
      return;
    }
    const value = getValueExpression(decl);
    if (value) {
      // Keep the original identifier as origin so name-based security mapping still works
      const before = out.length;
      expandHandler(origin, value, out, depth + 1);
      if (out.length === before) out.push({ origin, node });
      return;
    }
    out.push({ origin, node });
  }
}

/**
 * Finds every response a handler can produce.
 * The first parameter of the handler is the Hono Context; only calls on *that* parameter are considered,
 * so `map.get()`, `fetch().json()` etc. are never mistaken for responses.
 */
export function collectResponses(fn: Node, options: HandlerAnalysisOptions, ctxIndex = 0, depth = 0, visited = new Set<string>()): FoundResponse[] {
  const responses: FoundResponse[] = [];
  visited.add(nodeKey(fn));
  const params = (fn as any).getParameters?.() as Node[] | undefined;
  const ctxParam = params?.[ctxIndex];
  const ctxKey = ctxParam ? nodeKey(ctxParam) : undefined;
  const typedNames = new Set(options.typedHelperNames ?? ['typed']);
  const infer = options.inferResponses !== false;

  const isCtx = (expr: Node): boolean => {
    if (!ctxKey) return false;
    const target = unwrapExpression(expr);
    if (!Node.isIdentifier(target)) return false;
    const decl = resolveDeclaration(target);
    return !!decl && Node.isParameterDeclaration(decl) && nodeKey(decl) === ctxKey;
  };

  // `c.status(201); return c.json(body)`: what was set earlier in a block that also holds the response.
  const setBefore = <T>(call: CallExpression, method: string, read: (args: Node[]) => T | undefined): T | undefined => {
    let found: T | undefined;
    for (const other of fn.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = unwrapExpression(other.getExpression());
      if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== method || !isCtx(callee.getExpression())) continue;
      const statement = other.getParent();
      if (!statement || !Node.isExpressionStatement(statement) || statement.getEnd() > call.getStart()) continue;
      const block = statement.getParent();
      if (!block || !block.getDescendants().includes(call)) continue;
      found = read(other.getArguments()) ?? found;
    }
    return found;
  };
  const statusSetBefore = (call: CallExpression) => setBefore(call, 'status', args => statusesOf(args[0]));
  /**
   * From the headers passed to `c.body(data, 200, headers)` / `c.body(data, { headers })`, or `c.header('Content-Type', ...)`.
   * `c.text()` and `c.html()` replace any content type but the one in their third argument.
   */
  const contentTypeOf = (call: CallExpression, method: string): string | undefined => {
    const args = call.getArguments();
    if (method === 'text' || method === 'html') return contentTypeIn(args[2]);
    return contentTypeIn(args[2])
      ?? contentTypeIn(propertyOf(args[1], 'headers'))
      ?? setBefore(call, 'header', ([name, value]) => (evaluateStaticString(name)?.toLowerCase() === 'content-type' ? mediaType(evaluateStaticString(value)) : undefined));
  };

  for (const call of fn.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = unwrapExpression(call.getExpression());
    const args = call.getArguments();

    // typed(c, Schema, data, status?)
    if (Node.isIdentifier(callee) && isTypedHelper(callee, typedNames) && args.length >= 3) {
      const { schema } = extractZodSchemaWithMeta(args[1], options.zod);
      const isRef = typeof schema?.$ref === 'string';
      for (const status of statusesOf(args[3]) ?? [200]) {
        responses.push({
          statusCode: status,
          schema: {
            name: isRef ? schema.$ref.split('/').pop() : getSchemaName(args[1]),
            jsonSchema: schema,
            zodExpression: args[1].getText(),
            isAnonymous: true
          },
          contentType: 'application/json',
          source: 'typed'
        });
      }
      continue;
    }

    // Response helpers that receive the context: ok(c, data), ApiResponse.success(c, data), sendError(c, 404, ...)
    if (!(Node.isPropertyAccessExpression(callee) && isCtx(callee.getExpression()))) {
      const ctxArg = args.findIndex(a => isCtx(a));
      if (ctxArg >= 0 && !isInsideTypedCall(call, typedNames)) {
        responses.push(...helperResponses(call, ctxArg, options, depth, visited));
      }
      continue;
    }
    // Skip c.json() calls that are the data argument of typed() (already documented)
    if (isInsideTypedCall(call, typedNames)) continue;

    const method = callee.getName();
    switch (method) {
      case 'json': {
        const statuses = statusesOf(args[1]) ?? statusSetBefore(call) ?? [200];
        // c.json<ApiResponse<User>>(...) documents the declared type, not the literal's narrower type
        const typeArg = call.getTypeArguments()[0];
        const jsonSchema = !infer ? undefined : typeArg ? safeTypeToSchema(typeArg) : args[0] ? safeTypeToSchema(args[0]) : undefined;
        for (const status of statuses) {
          responses.push({
            statusCode: status,
            schema: jsonSchema !== undefined ? { jsonSchema, isAnonymous: true } : undefined,
            contentType: 'application/json',
            source: 'inferred'
          });
        }
        break;
      }
      case 'text':
      case 'html': {
        for (const status of statusesOf(args[1]) ?? statusSetBefore(call) ?? [200]) {
          responses.push({
            statusCode: status,
            schema: { jsonSchema: { type: 'string' }, isAnonymous: true },
            contentType: contentTypeOf(call, method) ?? (method === 'text' ? 'text/plain' : 'text/html'),
            source: 'inferred',
            ...(method === 'text' ? { sentWith: 'text' as const } : {})
          });
        }
        break;
      }
      case 'body': {
        const isNull = args[0] && unwrapExpression(args[0]).getKind() === SyntaxKind.NullKeyword;
        const contentType = contentTypeOf(call, method) ?? 'application/octet-stream';
        for (const status of statusesOf(args[1]) ?? statusSetBefore(call) ?? [200]) {
          responses.push({
            statusCode: status,
            schema: isNull || status === 204 || status === 304 ? undefined : { jsonSchema: contentTypeSchema(contentType), isAnonymous: true },
            contentType: isNull ? undefined : contentType,
            source: 'inferred',
            sentWith: 'body'
          });
        }
        break;
      }
      case 'redirect':
        for (const status of statusesOf(args[1]) ?? [302]) {
          responses.push({ statusCode: status, description: 'Redirect', source: 'inferred' });
        }
        break;
      case 'notFound':
        responses.push({ statusCode: 404, description: 'Not Found', source: 'inferred' });
        break;
      case 'newResponse':
        for (const status of statusesOf(args[1]) ?? [200]) {
          const contentType = contentTypeOf(call, method);
          const schema = contentType && args[0]?.getKind() !== SyntaxKind.NullKeyword ? { jsonSchema: contentTypeSchema(contentType), isAnonymous: true } : undefined;
          responses.push({ statusCode: status, schema, contentType: schema && contentType, source: 'inferred', sentWith: 'body' });
        }
        break;
      default:
        break;
    }
  }

  responses.push(...returnedResponses(fn, infer));
  return responses;
}

/**
 * Web standard responses the function returns itself: `return new Response(csv, { headers })`, `Response.json(data)`.
 * One that is built for another purpose, or in a nested function, is not a response of the route.
 */
function returnedResponses(fn: Node, infer: boolean): IRResponse[] {
  const out: IRResponse[] = [];
  const add = (raw: Node | undefined, depth = 0): void => {
    let node = raw && unwrapExpression(raw);
    while (Node.isAwaitExpression(node)) node = unwrapExpression(node.getExpression());
    if (!node || depth > 5) return;
    if (Node.isConditionalExpression(node)) {
      add(node.getWhenTrue(), depth + 1);
      add(node.getWhenFalse(), depth + 1);
    } else if (Node.isIdentifier(node)) {
      const decl = resolveDeclaration(node);
      if (Node.isVariableDeclaration(decl)) add(decl.getInitializer(), depth + 1);
    } else if (Node.isNewExpression(node) && isWebResponse(node.getExpression())) {
      out.push(...webResponses(node.getArguments(), infer));
    } else if (Node.isCallExpression(node)) {
      const callee = unwrapExpression(node.getExpression());
      if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== 'json' || !isWebResponse(callee.getExpression())) return;
      const [data, init] = node.getArguments();
      const jsonSchema = infer && data ? safeTypeToSchema(data) : undefined;
      for (const status of statusesOf(propertyOf(init, 'status')) ?? [200]) {
        out.push({
          statusCode: status,
          schema: jsonSchema !== undefined ? { jsonSchema, isAnonymous: true } : undefined,
          contentType: 'application/json',
          source: 'inferred'
        });
      }
    }
  };
  const body = Node.isArrowFunction(fn) ? fn.getBody() : undefined;
  if (body && !Node.isBlock(body)) add(body);
  for (const statement of fn.getDescendantsOfKind(SyntaxKind.ReturnStatement)) {
    if (statement.getFirstAncestor(isFunctionLike) === fn) add(statement.getExpression());
  }
  return out;
}

function isWebResponse(raw: Node): boolean {
  const node = unwrapExpression(raw);
  if (!Node.isIdentifier(node) || node.getText() !== 'Response') return false;
  const decl = resolveDeclaration(node);
  return !decl || decl.getSourceFile().isDeclarationFile();
}

/** `new Response(body, init)`: one response for each status it can have. */
function webResponses([body, init]: Node[], infer: boolean): IRResponse[] {
  return (statusesOf(propertyOf(init, 'status')) ?? [200]).map(status => webResponse(status, body, init, infer));
}

function webResponse(status: number, body: Node | undefined, init: Node | undefined, infer: boolean): IRResponse {
  const node = body && unwrapExpression(body);
  const unknown: IRResponse = { statusCode: status, source: 'inferred' };
  if (!node || node.getKind() === SyntaxKind.NullKeyword || node.getText() === 'undefined' || status === 204 || status === 304) return unknown;
  // `new Response(res.body, res)`: the type is whatever the other response has
  if (init && !objectLiteral(init)) return unknown;

  let headers = propertyOf(init, 'headers');
  const wrapped = headers && unwrapExpression(headers);
  if (Node.isNewExpression(wrapped)) headers = wrapped.getArguments()[0]; // new Headers({ ... })
  const contentType = contentTypeIn(headers) ?? (headers ? undefined : isText(node) ? 'text/plain' : 'application/octet-stream');
  if (!contentType) return unknown;

  // `new Response(JSON.stringify(data), ...)`
  const data = Node.isCallExpression(node) && node.getExpression().getText() === 'JSON.stringify' ? node.getArguments()[0] : undefined;
  const jsonSchema = (infer && /json$/.test(contentType) && data && safeTypeToSchema(data)) || contentTypeSchema(contentType);
  return { statusCode: status, schema: { jsonSchema, isAnonymous: true }, contentType, source: 'inferred' };
}

function isText(node: Node): boolean {
  const type = node.getType();
  const members = (type.isUnion() ? type.getUnionTypes() : [type]).filter(t => !t.isNull() && !t.isUndefined());
  return members.length > 0 && members.every(t => t.isString() || t.isStringLiteral() || t.isTemplateLiteral());
}

/**
 * Responses of a helper call such as `ok(c, data)`. Hono's `c.json()` returns `TypedResponse<Data, Status, Format>`
 * (what the RPC client uses), so a helper that returns it carries its body and status in its return type, generics
 * included. Helpers declared as returning a plain `Response` are followed into their body instead.
 */
function helperResponses(call: CallExpression, ctxArg: number, options: HandlerAnalysisOptions, depth: number, visited: Set<string>): FoundResponse[] {
  let returnType: Type | undefined;
  try {
    returnType = call.getReturnType();
  } catch {
    return [];
  }
  const fn = depth < 3 ? resolveFunction(call.getExpression()) : undefined;
  const body = () => (fn && !visited.has(nodeKey(fn)) ? collectResponses(fn, options, ctxArg, depth + 1, new Set(visited)) : []);

  const fromType = typedResponsesOf(returnType, call, () => {
    // The type has no usable status (e.g. `c.json<T>(data, 201)`: one explicit type argument turns off
    // inference of the status). Read it from the helper's body instead.
    const statuses = body().map(r => Number(r.statusCode)).filter(n => n >= 100 && n <= 599);
    return statuses.length ? [...new Set(statuses)] : undefined;
  }, (status, sentWith) => {
    // The type does not say which content type `c.body()` / `c.text()` sends: read it from the helper's body
    const raw = body().filter(r => r.contentType && r.sentWith === sentWith);
    const sameStatus = raw.filter(r => Number(r.statusCode) === status);
    if (sameStatus.length) return sameStatus;
    return new Set(raw.map(r => r.contentType)).size === 1 ? [raw[0]] : [];
  });
  if (fromType) return fromType;
  return isResponseLike(returnType) ? body() : [];
}

function typedResponsesOf(
  type: Type,
  call: CallExpression,
  bodyStatuses: () => number[] | undefined,
  rawResponses: (status: number, sentWith: 'text' | 'body') => IRResponse[]
): FoundResponse[] | undefined {
  const members = unwrapPromise(type);
  const typed = members.filter(m => m.getProperty('_status') && m.getProperty('_format'));
  if (!typed.length) return undefined;

  const out: FoundResponse[] = [];
  for (const member of typed) {
    const statusType = member.getProperty('_status')!.getTypeAtLocation(call);
    let statuses = literalValuesOfType(statusType)?.filter((v): v is number => typeof v === 'number');
    const passed = statusesPassedTo(call);
    if (!statuses?.length || statuses.length > 10) {
      // A wide status type (`status: ContentfulStatusCode`): use a status literal passed to this call, else the
      // statuses written in the helper's body, else 200
      statuses = passed.length ? [passed[0]] : bodyStatuses() ?? [200];
    } else if (statuses.length > 1) {
      // A small union (`status: 400 | 404 | 409`, `SuccessStatusCode`): the helper can send any of them, but this
      // call passes one
      const hit = passed.find(p => statuses!.includes(p));
      if (hit !== undefined) statuses = [hit];
    }
    const format = literalValuesOfType(member.getProperty('_format')!.getTypeAtLocation(call))?.[0];
    const dataType = sentType(member) ?? member.getProperty('_data')?.getTypeAtLocation(call);
    let schema: any;
    if (dataType && !dataType.isNever()) {
      try {
        schema = typeToSchema(dataType, call);
      } catch {
        schema = undefined;
      }
    }
    for (const status of statuses) {
      if (format === 'text') {
        const types = rawResponses(status, 'text').map(r => r.contentType);
        for (const contentType of types.length ? types : ['text/plain']) {
          out.push({ statusCode: status, schema: { jsonSchema: { type: 'string' }, isAnonymous: true }, contentType, source: 'inferred', sentWith: 'text' });
        }
      } else if (format === 'json') {
        out.push({ statusCode: status, schema: schema !== undefined ? { jsonSchema: schema, isAnonymous: true } : undefined, contentType: 'application/json', source: 'inferred' });
      } else {
        const raw = format === 'body' && status !== 204 && status !== 304 ? rawResponses(status, 'body') : [];
        for (const { schema: rawSchema, contentType } of raw) out.push({ statusCode: status, schema: rawSchema, contentType, source: 'inferred', sentWith: 'body' });
        if (!raw.length) out.push({ statusCode: status, source: 'inferred' });
      }
    }
  }
  return out;
}

/**
 * The type given to `c.json()`. `_data` holds what is left after Hono's `JSONParsed<T>`, where a Date is already a plain
 * `string` and `unknown` is any JSON value; the alias `JSONRespondReturn<T, Status>` still has the original `T`.
 */
function sentType(response: Type): Type | undefined {
  return response.getAliasSymbol()?.getName() === 'JSONRespondReturn' ? response.getAliasTypeArguments()[0] : undefined;
}

function unwrapPromise(type: Type): Type[] {
  let current = type;
  for (let i = 0; i < 3 && current.getSymbol()?.getName() === 'Promise'; i++) {
    const [inner] = current.getTypeArguments();
    if (!inner) break;
    current = inner;
  }
  return current.isUnion() ? current.getUnionTypes() : [current];
}

function isResponseLike(type: Type): boolean {
  return unwrapPromise(type).some(t => t.isAny() || t.getSymbol()?.getName() === 'Response' || (t.isIntersection() && t.getIntersectionTypes().some(i => i.getSymbol()?.getName() === 'Response')));
}

// ---------------------------------------------------------------------------
// Thrown errors
// ---------------------------------------------------------------------------

const MAX_THROW_DEPTH = 3;

/**
 * Errors with a known status thrown by a handler, or by the functions it calls (services, guards, ...) up to a
 * few levels deep: `throw new HTTPException(404)`, `throw new AppError(404, 'x')`, `throw new NotFoundError()`.
 */
export function collectThrownErrors(fn: Node, depth = 0, visited = new Map<string, number>()): ThrownError[] {
  const key = nodeKey(fn);
  // A function reached first through a deep chain must still be followed when the handler also calls it directly.
  if ((visited.get(key) ?? Infinity) <= depth) return [];
  visited.set(key, depth);
  const out: ThrownError[] = [];

  for (const statement of fn.getDescendantsOfKind(SyntaxKind.ThrowStatement)) {
    const expr = unwrapExpression(statement.getExpression());
    if (!Node.isNewExpression(expr)) continue;
    const thrown = thrownError(expr);
    if (thrown) out.push(thrown);
  }
  if (depth < MAX_THROW_DEPTH) {
    for (const call of fn.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const target = resolveFunction(call.getExpression());
      if (target) out.push(...collectThrownErrors(target, depth + 1, visited));
    }
  }
  return out;
}

function isHttpExceptionName(node: Node): boolean {
  return Node.isIdentifier(node) && (node.getText() === 'HTTPException' || getImportInfo(node)?.importedName === 'HTTPException');
}

function thrownError(expr: Node & { getExpression(): Node; getArguments(): Node[] }): ThrownError | undefined {
  const ctor = unwrapExpression(expr.getExpression());
  const args = expr.getArguments();
  if (isHttpExceptionName(ctor)) {
    return { statuses: statusesOf(args[0]) ?? [500], httpException: true, message: optionMessage(args[1]), className: 'HTTPException' };
  }
  const decl = Node.isIdentifier(ctor) || Node.isPropertyAccessExpression(ctor) ? resolveDeclaration(ctor) : undefined;
  if (!decl || !Node.isClassDeclaration(decl)) return undefined;
  const found = classStatus(decl, args, 0);
  if (!found?.statuses?.length) return undefined;
  return { ...found, statuses: found.statuses, className: decl.getName() ?? 'Error' };
}

type ArgList = (Node | undefined)[];

/** Follows `constructor(...) { super(404, message) }` chains and `status = 404` fields to find the status. */
function classStatus(
  cls: import('ts-morph').ClassDeclaration,
  args: ArgList,
  depth: number
): { statuses?: number[]; httpException: boolean; message?: string } | undefined {
  if (depth > 6) return undefined;
  if (cls.getName() === 'HTTPException' && (cls.getSourceFile().isDeclarationFile() || cls.getSourceFile().getFilePath().includes('/node_modules/'))) {
    return { statuses: args[0] ? statusesOf(args[0]) : [500], httpException: true, message: args[1] ? optionMessage(args[1]) : undefined };
  }

  const ctor = cls.getConstructors()[0];
  const params = ctor?.getParameters() ?? [];
  const valueOfParam = (i: number) => args[i] ?? params[i]?.getInitializer();
  let message: string | undefined;
  params.forEach((p, i) => {
    if (p.getName() === 'message') {
      const v = valueOfParam(i);
      const text = v ? evaluateStatic(v) : undefined;
      if (typeof text === 'string') message = text;
    }
  });

  // constructor(public status: number, ...) / constructor(status: 404 | 409)
  for (let i = 0; i < params.length; i++) {
    if (!STATUS_NAMES.has(params[i].getName())) continue;
    const statuses = statusesOf(valueOfParam(i));
    if (statuses) return { statuses, httpException: false, message };
  }

  // status = 404 / readonly status = 404 as const (here or in a base class)
  for (let c: typeof cls | undefined = cls; c; c = c.getBaseClass()) {
    for (const name of STATUS_NAMES) {
      const init = c.getProperty(name)?.getInitializer();
      const statuses = init ? statusesOf(init) : undefined;
      if (statuses) return { statuses, httpException: isHttpExceptionClass(cls), message };
    }
  }

  // super(404, message) or an implicit constructor passing the arguments through
  const base = cls.getBaseClass();
  if (!base) return undefined;
  let baseArgs: ArgList = args;
  if (ctor) {
    const superCall = ctor.getDescendantsOfKind(SyntaxKind.CallExpression).find(c => c.getExpression().getKind() === SyntaxKind.SuperKeyword);
    if (!superCall) return undefined;
    baseArgs = superCall.getArguments().map(a => {
      const target = unwrapExpression(a);
      if (Node.isIdentifier(target)) {
        const index = params.findIndex(p => p.getName() === target.getText());
        if (index >= 0) return valueOfParam(index);
      }
      return a;
    });
  }
  const inherited = classStatus(base, baseArgs, depth + 1);
  return inherited ? { ...inherited, message: message ?? inherited.message } : undefined;
}

function isHttpExceptionClass(cls: import('ts-morph').ClassDeclaration): boolean {
  for (let c: typeof cls | undefined = cls; c; c = c.getBaseClass()) if (c.getName() === 'HTTPException') return true;
  return false;
}

function optionMessage(node: Node | undefined): string | undefined {
  const opts = node ? evaluateStatic(node) : undefined;
  return opts && typeof opts === 'object' && !Array.isArray(opts) && typeof (opts as any).message === 'string' ? (opts as any).message : undefined;
}

/**
 * The responses an `app.onError((err, c) => ...)` handler produces. A status taken from the error
 * (`err.status` typed as a wide union or `number`) becomes `'any'`.
 */
export function collectErrorHandlerResponses(handler: Node, options: HandlerAnalysisOptions): ErrorHandlerResponse[] {
  const items: HandlerItem[] = [];
  expandHandler(handler, handler, items, 0);
  const fn = items.map(i => unwrapExpression(i.node)).find(isFunctionLike);
  if (!fn) return [];
  const params = (fn as any).getParameters?.() as Node[] | undefined;
  const ctxParam = params?.[1];
  if (!ctxParam) return [];
  const ctxKey = nodeKey(ctxParam);
  const out: ErrorHandlerResponse[] = [];
  const isCtxArg = (a: Node) => {
    const t = unwrapExpression(a);
    const d = Node.isIdentifier(t) ? resolveDeclaration(t) : undefined;
    return !!d && nodeKey(d) === ctxKey;
  };

  for (const call of fn.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = unwrapExpression(call.getExpression());
    const args = call.getArguments();
    const receiver = Node.isPropertyAccessExpression(callee) ? unwrapExpression(callee.getExpression()) : undefined;
    const receiverDecl = receiver && Node.isIdentifier(receiver) ? resolveDeclaration(receiver) : undefined;
    const onCtx = !!receiverDecl && nodeKey(receiverDecl) === ctxKey;

    let responses: IRResponse[] = [];
    let statusArg: Node | undefined;
    if (onCtx && Node.isPropertyAccessExpression(callee) && ['json', 'text', 'html', 'body'].includes(callee.getName())) {
      responses = responsesOfCall(call, callee.getName(), options);
      statusArg = args[1];
    } else if (!onCtx && args.some(isCtxArg)) {
      const ctxArg = args.findIndex(isCtxArg);
      responses = helperResponses(call, ctxArg, options, 0, new Set([nodeKey(fn)]));
      statusArg = args.find(a => /status/i.test(a.getText()));
    } else {
      continue;
    }
    for (const response of responses) {
      const statuses = statusArg ? wideOrStatuses(statusArg) : [Number(response.statusCode)];
      out.push({ statuses, response });
    }
  }
  return dedupeErrorResponses(out);
}

function responsesOfCall(call: CallExpression, method: string, options: HandlerAnalysisOptions): IRResponse[] {
  const args = call.getArguments();
  const status = 200;
  if (method === 'json') {
    const typeArg = call.getTypeArguments()[0];
    const schema = options.inferResponses === false ? undefined : typeArg ? safeTypeToSchema(typeArg) : args[0] ? safeTypeToSchema(args[0]) : undefined;
    return [{ statusCode: status, schema: schema !== undefined ? { jsonSchema: schema, isAnonymous: true } : undefined, contentType: 'application/json', source: 'inferred' }];
  }
  if (method === 'text' || method === 'html') {
    return [{ statusCode: status, schema: { jsonSchema: { type: 'string' }, isAnonymous: true }, contentType: method === 'text' ? 'text/plain' : 'text/html', source: 'inferred' }];
  }
  return [{ statusCode: status, source: 'inferred' }];
}

function wideOrStatuses(node: Node): number[] | 'any' {
  const statuses = statusesOf(node);
  return statuses && statuses.length <= 10 ? statuses : 'any';
}

function dedupeErrorResponses(items: ErrorHandlerResponse[]): ErrorHandlerResponse[] {
  const seen = new Set<string>();
  return items.filter(i => {
    const key = JSON.stringify([i.statuses, i.response.contentType, i.response.schema?.jsonSchema]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isTypedHelper(callee: Node, names: Set<string>): boolean {
  if (!Node.isIdentifier(callee)) return false;
  if (names.has(callee.getText())) return true;
  const info = getImportInfo(callee);
  return !!info && names.has(info.importedName);
}

function isInsideTypedCall(call: CallExpression, names: Set<string>): boolean {
  const parentCall = call.getFirstAncestorByKind(SyntaxKind.CallExpression);
  if (!parentCall) return false;
  const callee = unwrapExpression(parentCall.getExpression());
  return isTypedHelper(callee, names);
}

/** Possible status codes of a status argument: literal, constant, enum, `{ status: 201 }`, or a literal-union type. */
export function statusesOf(node: Node | undefined): number[] | undefined {
  if (!node) return undefined;
  const value = evaluateStatic(node);
  if (typeof value === 'number') return [value];
  if (typeof value === 'string' && /^\d{3}$/.test(value)) return [Number(value)];
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof (value as any).status === 'number') {
    return [(value as any).status];
  }
  const target = unwrapExpression(node);
  if (Node.isObjectLiteralExpression(target)) {
    const statusProp = target.getProperty('status');
    if (statusProp && Node.isPropertyAssignment(statusProp)) return statusesOf(statusProp.getInitializer());
    return undefined;
  }
  // `status as 201` asserts the status even when `status` itself is typed as any status code
  return statusesOfType(node) ?? (target !== node ? statusesOfType(target) : undefined);
}

/** Status codes of a literal (union) type; a union of more than 10 codes (e.g. ContentfulStatusCode) is "unknown". */
function statusesOfType(node: Node): number[] | undefined {
  try {
    const literals = literalValuesOfType(node.getType());
    const numbers = literals?.filter((v): v is number => typeof v === 'number');
    if (numbers && numbers.length && numbers.length === literals!.length && numbers.length <= 10) return numbers;
  } catch {
    // ignore
  }
  return undefined;
}

function safeTypeToSchema(node: Node): any {
  try {
    return typeToSchema(node.getType(), node);
  } catch {
    return undefined;
  }
}

/** The value of an object literal's property, also when the object is a `const`. */
function propertyOf(raw: Node | undefined, name: string): Node | undefined {
  const object = objectLiteral(raw);
  const prop = object?.getProperties().find(p => getPropertyName(p)?.toLowerCase() === name);
  if (!prop) return undefined;
  return Node.isPropertyAssignment(prop) ? prop.getInitializer() : Node.isShorthandPropertyAssignment(prop) ? prop.getNameNode() : undefined;
}

function objectLiteral(raw: Node | undefined): ObjectLiteralExpression | undefined {
  let node = raw && unwrapExpression(raw);
  if (Node.isIdentifier(node)) {
    const value = getValueExpression(resolveDeclaration(node));
    node = value && unwrapExpression(value);
  }
  return Node.isObjectLiteralExpression(node) ? node : undefined;
}

/** The media type in `{ 'Content-Type': 'text/csv; charset=utf-8' }`; other headers may be computed at runtime. */
function contentTypeIn(headers: Node | undefined): string | undefined {
  return mediaType(evaluateStaticString(propertyOf(headers, 'content-type')));
}

function mediaType(value: string | undefined): string | undefined {
  return value?.split(';')[0].trim().toLowerCase() || undefined;
}
