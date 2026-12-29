import { Node, SyntaxKind } from 'ts-morph';
import type { BindingElement, CallExpression, PropertyAccessExpression, Type } from 'ts-morph';
import { extractZodSchemaWithMeta, objectFields } from '../../core/zod-extractor';
import type { ZodExtractContext } from '../../core/zod-extractor';
import {
  unwrapExpression,
  resolveDeclaration,
  getPropertyName,
  evaluateStaticString,
  isFunctionLike
} from '../../core/ast-utils';
import {
  MAX_DEPTH,
  frameOf,
  helperFrame,
  isRequestObject,
  requestMethod,
  parameterArguments,
  argumentFor,
  resolveDeclarationOf,
  initializerOf,
  unwrapAwait,
  outermostAssertion,
  outermostAwait
} from './frame';
import type { Frame } from './frame';
import { endsRequest, failedCheckEndsRequest, failureIsCaught, isConditional, isSkipped } from './rejection';
import type { StateOf } from './rejection';
import type { IRFormBody, IRJsonBody, IRParameter } from '../../core/ir';

/** Inputs a handler reads from the context itself, instead of through `zValidator`. */
export interface HandlerInputs {
  parameters: IRParameter[];
  /** Set when the handler, or a helper it passes the context to, reads a form body. */
  form?: IRFormBody;
  /** The handler also reads a JSON body, so a form is only one of the bodies it accepts. */
  readsJson?: boolean;
  /** The JSON body, when it is parsed with a schema. */
  json?: IRJsonBody;
}

type Location = 'query' | 'path' | 'header';
/** One value, read by name */
interface ValueSource { kind: 'value'; in: Location | 'form'; name: string; fallback: boolean }
/** Every value of a location: `c.req.query()`, `await c.req.parseBody()`; `without` are the ones taken out by `{ file, ...rest }` */
/** `optional`: a missing or unreadable body is replaced, as in `c.req.json().catch(() => ({}))` */
interface WholeSource { kind: 'whole'; in: Location | 'form' | 'json'; without?: string[]; optional?: boolean }
/** `{ page: c.req.query('page'), ...body }`; a spread has no `key`, and a value from elsewhere has no `source` */
interface ObjectSource { kind: 'object'; parts: Array<{ key?: string; source?: InputSource }> }
type InputSource = ValueSource | WholeSource | ObjectSource;

const PARSE_METHODS = new Set(['parse', 'parseAsync', 'safeParse', 'safeParseAsync']);
const REQUEST_READERS: Record<string, Location> = { query: 'query', queries: 'query', param: 'path', header: 'header' };
const FORM_READERS = new Set(['formData', 'parseBody']);

/**
 * Finds inputs that are read from the context and checked with Zod, in the handler and in the helpers it passes the
 * context to (up to three calls deep):
 *   - `schema.parse(c.req.query('x'))`, also `param` and `header`, `safeParse`, and a variable holding the value
 *   - `schema.parse(c.req.query())` and `schema.parse({ x: c.req.query('x') })`: every field of the schema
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
    if (requestMethod(call, frame) === 'json') inputs.readsJson = true;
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

  const { schema, optional } = extractZodSchemaWithMeta(schemaNode, zod, callsOf(frame));
  const enforced = (!callee.getName().startsWith('safe') || failedCheckEndsRequest(call, frame)) && !failureIsCaught(call, frame);
  const required = !optional && enforced && !mayBeMissing(call, source, frame);
  document(source, { schema, required }, { enforced, conditional: isConditional(call, frame) }, zod, inputs);
}

/** `if (raw) schema.parse(raw)`: the check is skipped when there is no value, and nothing else asks for one. */
function mayBeMissing(call: Node, source: InputSource, frame: Frame): boolean {
  if (source.kind !== 'value') return false;
  const missing = (in_: Frame): StateOf => node => {
    const read = Node.isIdentifier(node) || Node.isCallExpression(node) || Node.isPropertyAccessExpression(node) || Node.isElementAccessExpression(node)
      ? sourceOf(node, in_) : undefined;
    return read?.kind === 'value' && read.in === source.in && read.name === source.name && !read.fallback ? 'missing' : undefined;
  };
  if (!isSkipped(call, frame, missing)) return false;
  for (let f: Frame | undefined = frame; f; f = f.caller) {
    if (endsRequest(f, missing(f))) return false;
    // `const id = parseId(c); if (!id) return c.json(..., 400)`
    const result = f.call && outermostAwait(f.call).getParent();
    if (f.caller && Node.isVariableDeclaration(result) && endsRequest(f.caller, node => (Node.isIdentifier(node) && resolveDeclaration(node) === result ? 'missing' : undefined), { after: result })) return false;
  }
  return true;
}

/** What the check of an input says about it, whatever its fields are */
interface Check {
  /** Does a bad value end the request? */
  enforced: boolean;
  /** Is the check only done for some requests? */
  conditional: boolean;
}

/** Fields of a spread that the object around it also sets: after the spread (the input is not used) or before it (a default). */
interface Overrides { replaced: string[]; defaulted: string[] }

function document(
  source: InputSource,
  value: { schema: any; required: boolean },
  check: Check,
  zod: ZodExtractContext,
  inputs: HandlerInputs,
  { replaced, defaulted }: Overrides = { replaced: [], defaulted: [] }
): void {
  if (source.kind === 'value') {
    const field = { name: source.name, required: value.required && !source.fallback, schema: value.schema };
    if (source.in === 'form') formOf(inputs).fields.push(field);
    else addParameter(inputs, { in: source.in, ...field });
    return;
  }
  if (source.kind === 'whole' && source.in === 'json') {
    documentJson(source, value, check, zod, inputs, { replaced, defaulted });
    return;
  }
  // Only an object can describe the fields; other data derived from an upload (parsed rows) is not the form itself
  const fields = objectFields(value.schema, zod);
  if (!fields) return;
  const { enforced, conditional } = check;
  const field = (name: string) => ({ schema: fields.properties[name], required: enforced && fields.required.includes(name) && !defaulted.includes(name) });
  if (source.kind === 'whole') {
    const without = [...replaced, ...(source.without ?? [])];
    const location = source.in as Location | 'form';
    const names = Object.keys(fields.properties).filter(name => !without.includes(name));
    if (location !== 'form') {
      for (const name of names) addParameter(inputs, { in: location, name, ...field(name) });
      return;
    }
    const required = names.filter(name => field(name).required);
    const schema = enforced && !without.length && !defaulted.length ? value.schema : {
      type: 'object',
      properties: Object.fromEntries(names.map(name => [name, fields.properties[name]])),
      ...(required.length ? { required } : {})
    };
    const form = formOf(inputs);
    if (conditional) (form.alternatives ??= []).push(schema);
    else form.schemas.push(schema);
    return;
  }
  source.parts.forEach((part, i) => {
    if (!part.source) return;
    if (part.key === undefined) {
      const keys = (parts: ObjectSource['parts']) => parts.flatMap(p => p.key ?? []);
      document(part.source, value, check, zod, inputs, {
        replaced: [...replaced, ...keys(source.parts.slice(i + 1))],
        defaulted: [...defaulted, ...keys(source.parts.slice(0, i))]
      });
    } else if (part.key in fields.properties && !replaced.includes(part.key)) {
      document(part.source, field(part.key), check, zod, inputs);
    }
  });
}

/** The body parsed as a whole: the schema itself, without the fields the handler sets. */
function documentJson(
  source: WholeSource,
  value: { schema: any; required: boolean },
  { enforced, conditional }: Check,
  zod: ZodExtractContext,
  inputs: HandlerInputs,
  { replaced, defaulted }: Overrides
): void {
  const without = [...replaced, ...(source.without ?? [])];
  let schema = value.schema;
  const fields = !enforced || without.length || defaulted.length ? objectFields(value.schema, zod) : undefined;
  if (fields) {
    const names = Object.keys(fields.properties).filter(name => !without.includes(name));
    const required = enforced ? names.filter(name => fields.required.includes(name) && !defaulted.includes(name)) : [];
    schema = {
      type: 'object',
      properties: Object.fromEntries(names.map(name => [name, fields.properties[name]])),
      ...(required.length ? { required } : {})
    };
  }
  const body = (inputs.json ??= { schemas: [], required: false });
  if (conditional) (body.alternatives ??= []).push(schema);
  else body.schemas.push(schema);
  body.required ||= value.required && !source.optional && !conditional;
}

function addParameter(inputs: HandlerInputs, parameter: IRParameter): void {
  if (!inputs.parameters.some(p => p.in === parameter.in && p.name === parameter.name)) inputs.parameters.push(parameter);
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
    return source?.kind === 'value' ? { ...source, fallback: hasValue(node.getRight()) || source.fallback } : source;
  }

  if (Node.isObjectLiteralExpression(node)) {
    const parts: ObjectSource['parts'] = [];
    for (const prop of node.getProperties()) {
      const value = Node.isSpreadAssignment(prop) ? prop.getExpression()
        : Node.isPropertyAssignment(prop) ? prop.getInitializer()
        : Node.isShorthandPropertyAssignment(prop) ? prop.getNameNode() : undefined;
      const source = value && sourceOf(value, frame, depth + 1);
      const key = getPropertyName(prop);
      if (key !== undefined || Node.isSpreadAssignment(prop)) parts.push({ key, source });
    }
    return parts.some(part => part.source) ? { kind: 'object', parts } : undefined;
  }

  if (Node.isCallExpression(node)) {
    const reader = requestMethod(node, frame);
    if (reader && REQUEST_READERS[reader]) {
      if (!node.getArguments().length) return reader === 'queries' ? undefined : { kind: 'whole', in: REQUEST_READERS[reader] };
      const name = nameArgument(node, frame);
      return name === undefined ? undefined : { kind: 'value', in: REQUEST_READERS[reader], name, fallback: false };
    }
    if (reader === 'parseBody') return { kind: 'whole', in: 'form' };
    if (reader === 'json') return { kind: 'whole', in: 'json' };
    const field = formField(node, frame);
    if (field) return { kind: 'value', in: 'form', name: field, fallback: false };
    const callee = unwrapExpression(node.getExpression());
    if (Node.isPropertyAccessExpression(callee) && callee.getName() === 'catch') {
      const read = sourceOf(callee.getExpression(), frame, depth + 1);
      return read?.kind === 'whole' && read.in === 'json' ? { ...read, optional: true } : undefined;
    }
    const [first] = node.getArguments();
    if (callee.getText() === 'Object.fromEntries' && first && isFormData(entriesReceiver(first), frame)) return { kind: 'whole', in: 'form' };
    return undefined;
  }

  if (Node.isPropertyAccessExpression(node) || Node.isElementAccessExpression(node)) {
    const field = formField(node, frame);
    if (field) return { kind: 'value', in: 'form', name: field, fallback: false };
    // `upload.fields`, where `upload` is what a helper that reads the form returned
    return Node.isPropertyAccessExpression(node) && comesFromFormHelper(node.getExpression(), frame) ? { kind: 'whole', in: 'form' } : undefined;
  }

  if (Node.isIdentifier(node)) {
    const decl = resolveDeclaration(node);
    if (decl && Node.isVariableDeclaration(decl)) {
      const value = decl.getInitializer();
      if (!value) return undefined;
      return sourceOf(value, frame, depth + 1) ?? (comesFromFormHelper(node, frame) ? { kind: 'whole', in: 'form' } : undefined);
    }
    if (decl && Node.isBindingElement(decl)) {
      const field = formField(decl, frame);
      if (field) return { kind: 'value', in: 'form', name: field, fallback: false };
      // `const { page } = c.req.query()`
      const value = initializerOf(decl);
      if (value && isRest(decl)) {
        // `const { file, ...fields } = await c.req.parseBody()`: everything but the fields named next to it
        const rest = sourceOf(value, frame, depth + 1);
        const named = decl.getParent().getElements().filter(e => Node.isBindingElement(e) && e !== decl).map(e => boundName(e as BindingElement));
        if (rest?.kind === 'whole') return { ...rest, without: [...(rest.without ?? []), ...named] };
        return comesFromFormHelper(node, frame) ? { kind: 'whole', in: 'form' } : undefined;
      }
      const whole = value && Node.isCallExpression(unwrapAwait(value)) ? sourceOf(value, frame, depth + 1) : undefined;
      if (whole?.kind === 'whole' && whole.in !== 'form' && whole.in !== 'json') return { kind: 'value', in: whole.in, name: boundName(decl), fallback: !!decl.getInitializer() };
      return comesFromFormHelper(node, frame) ? { kind: 'whole', in: 'form' } : undefined;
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
  if (!call || !Node.isCallExpression(call) || isFormData(call, frame)) return false;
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
  const many = entryMethod(call) === 'getAll';
  const add = (name: string, required: boolean) => {
    const { fields } = formOf(inputs);
    const file = { type: 'string', format: 'binary' };
    const known = fields.find(f => f.name === name);
    if (known) known.required ||= required;
    else fields.push({ name, required, schema: many ? { type: 'array', items: file } : file });
  };
  const consider = (read: Node) => {
    const name = formField(read, frame);
    if (!name) return;
    const holder = outermostAssertion(read);
    const decl = Node.isBindingElement(read) ? read : holder.getParent();
    let uses: Node[] = [];
    let isFile = isFileType(holder) || isFileCheck(holder.getParent());
    if (decl && (Node.isBindingElement(decl) || Node.isVariableDeclaration(decl))) {
      const nameNode = decl.getNameNode();
      if (!Node.isIdentifier(nameNode)) return;
      uses = usesOf(decl, nameNode.getText(), frame);
      isFile = isFileType(nameNode) || uses.some(use => isFileType(use) || isFileCheck(use.getParent()));
    }
    if (!isFile) return;
    // The variable, or the same field read again: `if (!(body.file instanceof File)) ...; body.file.size`
    const when = (state: 'no-file' | 'file'): StateOf => node => (uses.includes(node) || (!Node.isBindingElement(node) && formField(node, frame) === name) ? state : undefined);
    // `if (title instanceof File) return c.json(..., 400)`: the field is a text
    if (endsRequest(frame, when('file'), { always: true })) return;
    add(name, endsRequest(frame, when('no-file')));
  };

  if (isFormEntryCall(call, frame)) consider(call);
  if (requestMethod(call, frame) !== 'parseBody') return;
  // `const body = await c.req.parseBody()`, then `body.file` / `body['file']`, or `const { file } = await c.req.parseBody()`
  const decl = outermostAwait(call).getParent();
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
  if (Node.isCallExpression(node)) return isFormEntryCall(node, frame) ? nameArgument(node, frame) : undefined;
  if (Node.isBindingElement(node)) {
    const decl = node.getParent().getParent();
    if (isRest(node)) return undefined;
    if (!Node.isVariableDeclaration(decl) || !isParsedBody(decl.getInitializer(), frame)) return undefined;
    return boundName(node);
  }
  if (Node.isPropertyAccessExpression(node) || Node.isElementAccessExpression(node)) {
    const value = initializerOf(resolveDeclarationOf(node.getExpression())) ?? node.getExpression();
    if (!isParsedBody(value, frame)) return undefined;
    return Node.isPropertyAccessExpression(node) ? node.getName() : evaluateStaticString(node.getArgumentExpression(), parameterArguments(frame));
  }
  return undefined;
}

/** `rest` in `{ x, ...rest }` */
function isRest(element: BindingElement): boolean {
  return !!element.getDotDotDotToken();
}

/** `x` in `{ x }`, `{ x: renamed }` and `{ 'x': renamed }`. */
function boundName(element: BindingElement): string {
  return element.getPropertyNameNode()?.getText().replace(/^['"]|['"]$/g, '') ?? element.getName();
}

function isParsedBody(value: Node | undefined, frame: Frame): boolean {
  const call = value && unwrapAwait(value);
  return !!call && Node.isCallExpression(call) && requestMethod(call, frame) === 'parseBody';
}

function isFormRead(call: CallExpression, frame: Frame): boolean {
  const method = requestMethod(call, frame);
  return !!method && FORM_READERS.has(method);
}

/** `form.get('x')` or `form.getAll('x')` on the FormData of the request. */
function isFormEntryCall(call: CallExpression, frame: Frame): boolean {
  return entryMethod(call) !== undefined && isFormData((unwrapExpression(call.getExpression()) as PropertyAccessExpression).getExpression(), frame);
}

function entryMethod(call: CallExpression): string | undefined {
  const callee = unwrapExpression(call.getExpression());
  return Node.isPropertyAccessExpression(callee) && /^get(All)?$/.test(callee.getName()) ? callee.getName() : undefined;
}

/** `form` in `form.entries()`, as in `Object.fromEntries(form.entries())`; any other node itself. */
function entriesReceiver(raw: Node): Node {
  const node = unwrapExpression(raw);
  const callee = Node.isCallExpression(node) && !node.getArguments().length ? unwrapExpression(node.getExpression()) : undefined;
  return Node.isPropertyAccessExpression(callee) && callee.getName() === 'entries' ? callee.getExpression() : raw;
}

/** A FormData the client sent: not one built with `new FormData()`, or read from the response of another service. */
function isFormData(raw: Node, frame: Frame): boolean {
  return typeNames(raw).join() === 'FormData' && comesFromRequest(raw, frame);
}

function comesFromRequest(raw: Node, frame: Frame, depth = 0): boolean {
  if (depth > 6) return false;
  const node = unwrapAwait(raw);
  const follow = (value: Node) => comesFromRequest(value, frame, depth + 1);

  if (Node.isIdentifier(node)) {
    const decl = resolveDeclaration(node);
    if (decl && Node.isParameterDeclaration(decl)) {
      // A parameter nobody gave a value for: nothing says the form is from elsewhere
      const argument = parameterArguments(frame)(decl);
      return !argument || follow(argument);
    }
    // `let form; try { form = await c.req.formData() } catch { ... }`
    const values = decl ? [initializerOf(decl), ...assignmentsTo(decl, node.getText())] : [];
    return values.some(value => value && follow(value));
  }
  if (Node.isPropertyAccessExpression(node)) return isRequestObject(node.getExpression(), frame) || follow(node.getExpression()); // c.var.form
  if (Node.isBinaryExpression(node)) return follow(node.getLeft()) || follow(node.getRight());
  if (Node.isConditionalExpression(node)) return follow(node.getWhenTrue()) || follow(node.getWhenFalse());
  if (!Node.isCallExpression(node)) return false;

  // A helper that is given the request: `readForm(c)`, `parseForm(c.req.raw)`
  if (node.getArguments().some(argument => isRequestObject(argument, frame))) return true;
  const callee = unwrapExpression(node.getExpression());
  if (!Node.isPropertyAccessExpression(callee)) return false;
  // `c.req.formData()`, `c.get('form')`, `c.req.formData().catch(() => null)`
  return isRequestObject(callee.getExpression(), frame) || (/^(then|catch|finally)$/.test(callee.getName()) && follow(callee.getExpression()));
}

/** The values given to a variable after its declaration: `form = ...` */
function assignmentsTo(decl: Node, name: string): Node[] {
  const scope = decl.getFirstAncestor(isFunctionLike) ?? decl.getSourceFile();
  return scope.getDescendantsOfKind(SyntaxKind.BinaryExpression)
    .filter(n => n.getOperatorToken().getKind() === SyntaxKind.EqualsToken && n.getLeft().getText() === name && resolveDeclaration(n.getLeft()) === decl)
    .map(n => n.getRight());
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
    // A list counts as what it holds: `form.getAll('files') as File[]`
    return members.map(t => (t.getArrayElementType() ?? t).getSymbol()?.getName() ?? '');
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Arguments and schemas
// ---------------------------------------------------------------------------

function nameArgument(call: CallExpression, frame: Frame): string | undefined {
  return evaluateStaticString(call.getArguments()[0], parameterArguments(frame));
}

/** Does the schema expression still depend on a parameter nobody gave a value for? */
function isParameter(node: Node): boolean {
  let root = node;
  while (Node.isPropertyAccessExpression(root) || Node.isCallExpression(root)) root = unwrapExpression(root.getExpression());
  const decl = Node.isIdentifier(root) ? resolveDeclaration(root) : undefined;
  return !!decl && (Node.isParameterDeclaration(decl) || Node.isBindingElement(decl));
}

/** The calls that lead to this function, outermost first: they give the parameters used in its schemas a value. */
function callsOf(frame: Frame): Array<{ fn: Node; args: Node[] }> {
  return [...(frame.caller ? callsOf(frame.caller) : []), ...(frame.call ? [{ fn: frame.fn, args: frame.args }] : [])];
}

function isZodSchema(node: Node): boolean {
  try {
    const type = node.getType();
    return !type.isAny() && !!type.getProperty('safeParse') && !!type.getProperty('parse');
  } catch {
    return false;
  }
}
