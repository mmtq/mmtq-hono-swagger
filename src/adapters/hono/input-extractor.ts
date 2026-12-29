import { Node, SyntaxKind } from 'ts-morph';
import type { CallExpression, Type } from 'ts-morph';
import { extractZodSchemaWithMeta } from '../../core/zod-extractor';
import type { ZodExtractContext } from '../../core/zod-extractor';
import {
  unwrapExpression,
  resolveDeclaration,
  getValueExpression,
  getPropertyName,
  evaluateStaticString,
  nodeKey,
  isFunctionLike,
  resolveFunction,
  statusesPassedTo
} from '../../core/ast-utils';
import type { IRFormBody, IRParameter } from '../../core/ir';

/** Inputs a handler reads from the context itself, instead of through `zValidator`. */
export interface HandlerInputs {
  parameters: IRParameter[];
  /** Set when the handler, or a helper it passes the context to, reads a form body. */
  form?: IRFormBody;
}

/** One function on the way from the handler to a helper, with the arguments it was called with. */
interface Frame {
  fn: Node;
  /** Key of the parameter that holds the Hono context */
  ctxKey: string;
  args: Node[];
  caller?: Frame;
}

type InputSource = { in: 'query' | 'path' | 'header' | 'form'; name: string; fallback: boolean } | { in: 'whole-form' };

const PARSE_METHODS = new Set(['parse', 'parseAsync', 'safeParse', 'safeParseAsync']);
const REQUEST_READERS: Record<string, 'query' | 'path' | 'header'> = { query: 'query', param: 'path', header: 'header' };
const FORM_READERS = new Set(['formData', 'parseBody']);
const MAX_DEPTH = 3;

/**
 * Finds inputs that are read from the context and checked with Zod, in the handler and in the helpers it passes the
 * context to (up to three calls deep):
 *   - `schema.parse(c.req.query('x'))`, also `param` and `header`, `safeParse`, and a variable holding the value
 *   - form bodies (`c.req.formData()`, `c.req.parseBody()`): the files read by name, and the schema the fields are parsed with
 * An input that is read without a schema is not documented.
 */
export function collectInputs(fn: Node, zod: ZodExtractContext, ctxIndex = 0): HandlerInputs {
  const inputs: HandlerInputs = { parameters: [] };
  const frame = frameOf(fn, ctxIndex, []);
  if (frame) visit(frame, zod, inputs, 0);
  return inputs;
}

function visit(frame: Frame, zod: ZodExtractContext, inputs: HandlerInputs, depth: number): void {
  for (const call of frame.fn.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    if (isFormRead(call, frame)) formOf(inputs);
    readFile(call, frame, inputs);
    readParsed(call, frame, zod, inputs);
    if (depth < MAX_DEPTH) {
      const helper = helperFrame(call, frame);
      if (helper) visit(helper, zod, inputs, depth + 1);
    }
  }
}

// ---------------------------------------------------------------------------
// Values checked with a schema
// ---------------------------------------------------------------------------

function readParsed(call: CallExpression, frame: Frame, zod: ZodExtractContext, inputs: HandlerInputs): void {
  const callee = unwrapExpression(call.getExpression());
  if (!Node.isPropertyAccessExpression(callee) || !PARSE_METHODS.has(callee.getName())) return;
  const value = call.getArguments()[0];
  const source = value && sourceOf(value, frame);
  if (!source || !isZodSchema(callee.getExpression())) return;
  // A generic helper (`queryParam(c, 'from', schema)`) is documented with the schema it was called with
  const schemaNode = argumentFor(callee.getExpression(), frame);
  if (isParameter(schemaNode)) return;

  const { schema, optional } = extractZodSchemaWithMeta(schemaNode, zod);
  if (source.in === 'whole-form') {
    // Only an object can describe the fields; other data derived from the upload (parsed rows) is not the form itself
    const target = zod.registry ? zod.registry.deref(schema) : schema;
    if (target?.type === 'object' || target?.properties || target?.allOf) formOf(inputs).schemas.push(schema);
    return;
  }

  const enforced = !callee.getName().startsWith('safe') || failedCheckEndsRequest(call, frame);
  const required = !optional && !source.fallback && enforced;
  if (source.in === 'form') {
    formOf(inputs).fields.push({ name: source.name, required, schema });
  } else if (!inputs.parameters.some(p => p.in === source.in && p.name === source.name)) {
    inputs.parameters.push({ in: source.in, name: source.name, required, schema });
  }
}

/** Where a value comes from: `c.req.query('x')`, `form.get('x')`, a whole form, or a variable holding one of those. */
function sourceOf(raw: Node, frame: Frame, depth = 0): InputSource | undefined {
  if (depth > 6) return undefined;
  const node = unwrapAwait(raw);

  if (Node.isBinaryExpression(node)) {
    // `c.req.query('page') ?? '1'`: there is a value to fall back to
    const operator = node.getOperatorToken().getKind();
    if (operator !== SyntaxKind.QuestionQuestionToken && operator !== SyntaxKind.BarBarToken) return undefined;
    const source = sourceOf(node.getLeft(), frame, depth + 1);
    return source && source.in !== 'whole-form' ? { ...source, fallback: hasValue(node.getRight()) || source.fallback } : source;
  }

  if (Node.isCallExpression(node)) {
    const reader = requestMethod(node, frame);
    if (reader && REQUEST_READERS[reader]) {
      const name = nameArgument(node, frame);
      return name === undefined ? undefined : { in: REQUEST_READERS[reader], name, fallback: false };
    }
    if (reader === 'parseBody') return { in: 'whole-form' };
    const field = formField(node, frame);
    if (field) return { in: 'form', name: field, fallback: false };
    const callee = unwrapExpression(node.getExpression());
    const [first] = node.getArguments();
    if (callee.getText() === 'Object.fromEntries' && first && isFormData(first)) return { in: 'whole-form' };
    return undefined;
  }

  if (Node.isPropertyAccessExpression(node) || Node.isElementAccessExpression(node)) {
    const field = formField(node, frame);
    if (field) return { in: 'form', name: field, fallback: false };
    // `upload.fields`, where `upload` is what a helper that reads the form returned
    return Node.isPropertyAccessExpression(node) && comesFromFormHelper(node.getExpression(), frame) ? { in: 'whole-form' } : undefined;
  }

  if (Node.isIdentifier(node)) {
    const decl = resolveDeclaration(node);
    if (decl && Node.isVariableDeclaration(decl)) {
      const value = decl.getInitializer();
      if (!value) return undefined;
      return sourceOf(value, frame, depth + 1) ?? (comesFromFormHelper(node, frame) ? { in: 'whole-form' } : undefined);
    }
    if (decl && Node.isBindingElement(decl)) {
      const field = formField(decl, frame);
      if (field) return { in: 'form', name: field, fallback: false };
      return comesFromFormHelper(node, frame) ? { in: 'whole-form' } : undefined;
    }
  }
  return undefined;
}

function hasValue(node: Node): boolean {
  const kind = unwrapExpression(node).getKind();
  return kind !== SyntaxKind.NullKeyword && unwrapExpression(node).getText() !== 'undefined';
}

/** `upload` / `fields` in `const upload = await readUpload(c)` / `const { fields } = await readUpload(c)`. */
function comesFromFormHelper(node: Node, frame: Frame): boolean {
  const value = initializerOf(resolveDeclarationOf(node));
  const call = value && unwrapAwait(value);
  if (!call || !Node.isCallExpression(call) || isFormData(call)) return false;
  const helper = helperFrame(call, frame);
  return !!helper && readsForm(helper, 0);
}

function readsForm(frame: Frame, depth: number): boolean {
  return frame.fn.getDescendantsOfKind(SyntaxKind.CallExpression).some(call => {
    if (isFormRead(call, frame)) return true;
    const helper = depth < MAX_DEPTH ? helperFrame(call, frame) : undefined;
    return !!helper && readsForm(helper, depth + 1);
  });
}

// ---------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------

function formOf(inputs: HandlerInputs): IRFormBody {
  return (inputs.form ??= { schemas: [], fields: [] });
}

/** A form entry that is used as a file, e.g. `const file = form.get('file'); if (!(file instanceof File)) throw ...` */
function readFile(call: CallExpression, frame: Frame, inputs: HandlerInputs): void {
  const add = (name: string, required: boolean) => {
    const { fields } = formOf(inputs);
    if (!fields.some(f => f.name === name)) fields.push({ name, required, schema: { type: 'string', format: 'binary' } });
  };
  const consider = (read: Node) => {
    const name = formField(read, frame);
    if (!name) return;
    const holder = outermostAssertion(read);
    const decl = Node.isBindingElement(read) ? read : holder.getParent();
    if (decl && (Node.isBindingElement(decl) || Node.isVariableDeclaration(decl))) {
      const nameNode = decl.getNameNode();
      if (!Node.isIdentifier(nameNode)) return;
      const uses = usesOf(decl, nameNode.getText(), frame);
      const isFile = isFileType(nameNode) || uses.some(use => isFileType(use) || isFileCheck(use.getParent()));
      if (isFile) add(name, failureEndsRequest(frame, n => Node.isIdentifier(n) && uses.includes(n), decl));
    } else if (isFileType(holder)) {
      add(name, false);
    }
  };

  if (isFormEntryCall(call)) consider(call);
  if (requestMethod(call, frame) !== 'parseBody') return;
  // `const body = await c.req.parseBody()`, then `body.file` / `body['file']`, or `const { file } = await c.req.parseBody()`
  let holder: Node = call;
  while (Node.isAwaitExpression(holder.getParent()) || isAssertion(holder.getParent())) holder = holder.getParent()!;
  const decl = holder.getParent();
  if (!decl || !Node.isVariableDeclaration(decl)) return;
  const nameNode = decl.getNameNode();
  if (Node.isObjectBindingPattern(nameNode)) {
    nameNode.getElements().forEach(consider);
  } else if (Node.isIdentifier(nameNode)) {
    for (const use of usesOf(decl, nameNode.getText(), frame)) {
      const access = use.getParent();
      if (access && (Node.isPropertyAccessExpression(access) || Node.isElementAccessExpression(access)) && access.getExpression() === use) consider(access);
    }
  }
}

/** The form field a node reads: `form.get('x')`, `body.x`, `body['x']`, or `x` in `const { x } = await c.req.parseBody()`. */
function formField(node: Node, frame: Frame): string | undefined {
  if (Node.isCallExpression(node)) return isFormEntryCall(node) ? nameArgument(node, frame) : undefined;
  if (Node.isBindingElement(node)) {
    const decl = node.getParent().getParent();
    if (!Node.isVariableDeclaration(decl) || !isParsedBody(decl.getInitializer(), frame)) return undefined;
    return node.getPropertyNameNode()?.getText().replace(/^['"]|['"]$/g, '') ?? node.getName();
  }
  if (Node.isPropertyAccessExpression(node) || Node.isElementAccessExpression(node)) {
    const value = initializerOf(resolveDeclarationOf(node.getExpression())) ?? node.getExpression();
    if (!isParsedBody(value, frame)) return undefined;
    return Node.isPropertyAccessExpression(node) ? node.getName() : evaluateStaticString(node.getArgumentExpression(), parameterArguments(frame));
  }
  return undefined;
}

function isParsedBody(value: Node | undefined, frame: Frame): boolean {
  const call = value && unwrapAwait(value);
  return !!call && Node.isCallExpression(call) && requestMethod(call, frame) === 'parseBody';
}

function isFormRead(call: CallExpression, frame: Frame): boolean {
  const method = requestMethod(call, frame);
  return !!method && FORM_READERS.has(method);
}

/** `form.get('x')` on a FormData that was received (not one built with `new FormData()` to send elsewhere). */
function isFormEntryCall(call: CallExpression): boolean {
  const callee = unwrapExpression(call.getExpression());
  return Node.isPropertyAccessExpression(callee) && callee.getName() === 'get' && isFormData(callee.getExpression());
}

function isFormData(raw: Node): boolean {
  const node = unwrapAwait(raw);
  if (typeNames(raw).join() !== 'FormData') return false;
  const value = Node.isIdentifier(node) ? initializerOf(resolveDeclarationOf(node)) : undefined;
  return !value || !Node.isNewExpression(unwrapExpression(value));
}

/** Where the function reads a variable. */
function usesOf(decl: Node, name: string, frame: Frame): Node[] {
  return frame.fn.getDescendantsOfKind(SyntaxKind.Identifier).filter(n => n.getText() === name && n.getParent() !== decl && resolveDeclaration(n) === decl);
}

/** `value instanceof File` */
function isFileCheck(node: Node | undefined): boolean {
  return Node.isBinaryExpression(node) && node.getOperatorToken().getKind() === SyntaxKind.InstanceOfKeyword && /^(File|Blob)$/.test(node.getRight().getText());
}

function isFileType(node: Node): boolean {
  const names = typeNames(node);
  return names.length > 0 && names.every(n => n === 'File' || n === 'Blob');
}

/** Names of the members of a node's type, without null and undefined. */
function typeNames(node: Node): string[] {
  try {
    const type: Type = node.getType();
    const members = (type.isUnion() ? type.getUnionTypes() : [type]).filter(t => !t.isNull() && !t.isUndefined());
    return members.map(t => t.getSymbol()?.getName() ?? '');
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Is a missing or invalid value rejected?
// ---------------------------------------------------------------------------

/** `safeParse` only makes an input mandatory when a failed result ends the request. */
function failedCheckEndsRequest(call: CallExpression, frame: Frame): boolean {
  let holder: Node = call;
  while (Node.isAwaitExpression(holder.getParent()) || isAssertion(holder.getParent())) holder = holder.getParent()!;
  const decl = holder.getParent();
  if (!decl || !Node.isVariableDeclaration(decl)) return false;
  const nameNode = decl.getNameNode();
  if (Node.isObjectBindingPattern(nameNode)) {
    const success = nameNode.getElements().find(e => (e.getPropertyNameNode()?.getText() ?? e.getName()) === 'success');
    return !!success && failureEndsRequest(frame, n => Node.isIdentifier(n) && resolveDeclaration(n) === success, decl);
  }
  return failureEndsRequest(
    frame,
    n => Node.isPropertyAccessExpression(n) && n.getName() === 'success' && resolveDeclaration(n.getExpression()) === decl,
    decl
  );
}

/** Looks for `if (!ok) throw ...`, `if (!ok) return c.json(..., 400)`, or `if (ok) return x; throw ...`. */
function failureEndsRequest(frame: Frame, isTarget: (node: Node) => boolean, after: Node): boolean {
  for (const statement of frame.fn.getDescendantsOfKind(SyntaxKind.IfStatement)) {
    if (statement.getStart() < after.getEnd()) continue;
    const condition = statement.getExpression();
    if (rejects(condition, isTarget)) {
      if (fails(statement.getThenStatement(), frame, true)) return true;
    } else if (accepts(condition, isTarget)) {
      const otherwise = statement.getElseStatement();
      if (otherwise && fails(otherwise, frame, true)) return true;
      // What follows the `if` only runs for a bad value when the `if` itself returned
      const next = !otherwise && returns(statement.getThenStatement(), frame) ? statement.getNextSiblings() : [];
      if (next.some(s => fails(s, frame, false))) return true;
    }
  }
  return false;
}

/** Is the condition true whenever the value is missing or invalid? */
function rejects(raw: Node, isTarget: (node: Node) => boolean): boolean {
  const node = unwrapExpression(raw);
  if (Node.isPrefixUnaryExpression(node) && node.getOperatorToken() === SyntaxKind.ExclamationToken) return accepts(node.getOperand(), isTarget);
  if (!Node.isBinaryExpression(node)) return false;
  const operator = node.getOperatorToken().getKind();
  if (operator === SyntaxKind.BarBarToken) return rejects(node.getLeft(), isTarget) || rejects(node.getRight(), isTarget);
  if (operator !== SyntaxKind.EqualsEqualsEqualsToken && operator !== SyntaxKind.EqualsEqualsToken) return false;
  const left = unwrapExpression(node.getLeft());
  const right = node.getRight().getText();
  // `file === null`, `result.success === false`, `typeof file === 'string'` (a form entry is a string or a File)
  if (isTarget(left)) return right === 'null' || right === 'undefined' || right === 'false';
  return Node.isTypeOfExpression(left) && isTarget(unwrapExpression(left.getExpression())) && /^['"`]string['"`]$/.test(right);
}

/** Is the condition exactly "the value is there": `ok`, `file instanceof File`? */
function accepts(raw: Node, isTarget: (node: Node) => boolean): boolean {
  const node = unwrapExpression(raw);
  if (isTarget(node)) return true;
  return Node.isBinaryExpression(node) && node.getOperatorToken().getKind() === SyntaxKind.InstanceOfKeyword && isTarget(unwrapExpression(node.getLeft()));
}

/**
 * The statement throws, or returns an error response. A response without a visible status (`fail(c, 'bad')`) counts as
 * `unknownStatus`; `c.json(body)` is a 200.
 */
function fails(statement: Node, frame: Frame, unknownStatus: boolean): boolean {
  return own(statement, frame).some(node => {
    if (Node.isThrowStatement(node)) return true;
    if (!Node.isReturnStatement(node)) return false;
    return node.getDescendantsOfKind(SyntaxKind.CallExpression).some(call => {
      const callee = unwrapExpression(call.getExpression());
      const onContext = Node.isPropertyAccessExpression(callee) && isContext(callee.getExpression(), frame);
      if (onContext && callee.getName() === 'notFound') return true;
      if (!onContext && !call.getArguments().some(a => isContext(a, frame))) return false;
      const statuses = statusesPassedTo(call);
      return statuses.length ? statuses.some(status => status >= 400) : !onContext && unknownStatus;
    });
  });
}

function returns(statement: Node, frame: Frame): boolean {
  return own(statement, frame).some(node => Node.isReturnStatement(node));
}

/** The statement and what is inside it, without nested functions. */
function own(statement: Node, frame: Frame): Node[] {
  return [statement, ...statement.getDescendants()].filter(node => node.getFirstAncestor(a => isFunctionLike(a)) === frame.fn);
}

// ---------------------------------------------------------------------------
// Context, helpers and arguments
// ---------------------------------------------------------------------------

function frameOf(fn: Node, ctxIndex: number, args: Node[], caller?: Frame): Frame | undefined {
  const ctx = (fn as { getParameters?(): Node[] }).getParameters?.()[ctxIndex];
  return ctx ? { fn, ctxKey: nodeKey(ctx), args, caller } : undefined;
}

/** The frame of a user function that receives the context: `parseCampusId(c)`. Undefined for recursion. */
function helperFrame(call: CallExpression, frame: Frame): Frame | undefined {
  const args = call.getArguments();
  const ctxIndex = args.findIndex(a => isContext(a, frame));
  const fn = ctxIndex >= 0 ? resolveFunction(call.getExpression()) : undefined;
  if (!fn) return undefined;
  for (let f: Frame | undefined = frame; f; f = f.caller) if (f.fn === fn) return undefined;
  return frameOf(fn, ctxIndex, args, frame);
}

function isContext(expr: Node, frame: Frame): boolean {
  const node = unwrapExpression(expr);
  const decl = Node.isIdentifier(node) ? resolveDeclaration(node) : undefined;
  return !!decl && Node.isParameterDeclaration(decl) && nodeKey(decl) === frame.ctxKey;
}

/** `query` for `c.req.query(...)` on the Hono context. */
function requestMethod(call: CallExpression, frame: Frame): string | undefined {
  const callee = unwrapExpression(call.getExpression());
  if (!Node.isPropertyAccessExpression(callee)) return undefined;
  const req = unwrapExpression(callee.getExpression());
  if (!Node.isPropertyAccessExpression(req) || req.getName() !== 'req' || !isContext(req.getExpression(), frame)) return undefined;
  return callee.getName();
}

function nameArgument(call: CallExpression, frame: Frame): string | undefined {
  return evaluateStaticString(call.getArguments()[0], parameterArguments(frame));
}

/** Looks up what the parameters of a helper (and of the helpers that called it) were called with. */
function parameterArguments(frame: Frame): (parameter: Node) => Node | undefined {
  return parameter => {
    for (let f: Frame | undefined = frame; f; f = f.caller) {
      const index = ((f.fn as { getParameters?(): Node[] }).getParameters?.() ?? []).indexOf(parameter);
      if (index >= 0) return f.args[index] ?? (Node.isParameterDeclaration(parameter) ? parameter.getInitializer() : undefined);
    }
    return undefined;
  };
}

function argumentFor(raw: Node, frame: Frame): Node {
  const lookup = parameterArguments(frame);
  let node = unwrapExpression(raw);
  for (let i = 0; i <= MAX_DEPTH && Node.isIdentifier(node); i++) {
    const decl = resolveDeclaration(node);
    const argument = decl && Node.isParameterDeclaration(decl) ? lookup(decl) : undefined;
    if (!argument) break;
    node = unwrapExpression(argument);
  }
  return node;
}

/** Does the schema expression still depend on a parameter nobody gave a value for? */
function isParameter(node: Node): boolean {
  let root = node;
  while (Node.isPropertyAccessExpression(root) || Node.isCallExpression(root)) root = unwrapExpression(root.getExpression());
  const decl = Node.isIdentifier(root) ? resolveDeclaration(root) : undefined;
  return !!decl && (Node.isParameterDeclaration(decl) || Node.isBindingElement(decl));
}

function isZodSchema(node: Node): boolean {
  try {
    const type = node.getType();
    return !type.isAny() && !!type.getProperty('safeParse') && !!type.getProperty('parse');
  } catch {
    return false;
  }
}

function resolveDeclarationOf(raw: Node): Node | undefined {
  const node = unwrapAwait(raw);
  return Node.isIdentifier(node) ? resolveDeclaration(node) : undefined;
}

/** The initializer a variable, or a destructured name, is taken from. */
function initializerOf(decl: Node | undefined): Node | undefined {
  if (decl && Node.isBindingElement(decl)) {
    // One level only: `const { fields } = value`
    const variable = decl.getParent().getParent();
    return Node.isVariableDeclaration(variable) ? variable.getInitializer() : undefined;
  }
  return getValueExpression(decl);
}

function unwrapAwait(raw: Node): Node {
  let node = unwrapExpression(raw);
  while (Node.isAwaitExpression(node)) node = unwrapExpression(node.getExpression());
  return node;
}

function isAssertion(node: Node | undefined): boolean {
  return Node.isParenthesizedExpression(node) || Node.isAsExpression(node) || Node.isNonNullExpression(node) || Node.isSatisfiesExpression(node);
}

/** `form.get('x') as File` for the call inside it. */
function outermostAssertion(node: Node): Node {
  let current = node;
  while (isAssertion(current.getParent())) current = current.getParent()!;
  return current;
}
