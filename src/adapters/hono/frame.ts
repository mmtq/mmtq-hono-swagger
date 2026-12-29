import { Node } from 'ts-morph';
import type { CallExpression } from 'ts-morph';
import { unwrapExpression, resolveDeclaration, getValueExpression, nodeKey, resolveFunction } from '../../core/ast-utils';

/** One function on the way from the handler to a helper, with the arguments it was called with. */
export interface Frame {
  fn: Node;
  /** Key of the parameter that holds the Hono context */
  ctxKey: string;
  args: Node[];
  caller?: Frame;
  /** The call in `caller` that leads here */
  call?: Node;
}

export const MAX_DEPTH = 3;

export function frameOf(fn: Node, ctxIndex: number, args: Node[], caller?: Frame, call?: Node): Frame | undefined {
  const ctx = (fn as { getParameters?(): Node[] }).getParameters?.()[ctxIndex];
  return ctx ? { fn, ctxKey: nodeKey(ctx), args, caller, call } : undefined;
}

/** The frame of a user function that receives the context: `parseCampusId(c)`. Undefined for recursion. */
export function helperFrame(call: CallExpression, frame: Frame): Frame | undefined {
  const args = call.getArguments();
  const ctxIndex = args.findIndex(a => isContext(a, frame));
  const fn = ctxIndex >= 0 ? resolveFunction(call.getExpression()) : undefined;
  if (!fn) return undefined;
  for (let f: Frame | undefined = frame; f; f = f.caller) if (f.fn === fn) return undefined;
  return frameOf(fn, ctxIndex, args, frame, call);
}

export function isContext(expr: Node, frame: Frame): boolean {
  const node = unwrapExpression(expr);
  const decl = Node.isIdentifier(node) ? resolveDeclaration(node) : undefined;
  return !!decl && Node.isParameterDeclaration(decl) && nodeKey(decl) === frame.ctxKey;
}

/** `query` for `c.req.query(...)` on the Hono context. */
export function requestMethod(call: CallExpression, frame: Frame): string | undefined {
  const callee = unwrapExpression(call.getExpression());
  if (!Node.isPropertyAccessExpression(callee)) return undefined;
  const req = unwrapExpression(callee.getExpression());
  if (!Node.isPropertyAccessExpression(req) || req.getName() !== 'req' || !isContext(req.getExpression(), frame)) return undefined;
  return callee.getName();
}

/** Looks up what the parameters of a helper (and of the helpers that called it) were called with. */
export function parameterArguments(frame: Frame): (parameter: Node) => Node | undefined {
  return parameter => {
    for (let f: Frame | undefined = frame; f; f = f.caller) {
      const index = ((f.fn as { getParameters?(): Node[] }).getParameters?.() ?? []).indexOf(parameter);
      if (index >= 0) return f.args[index] ?? (Node.isParameterDeclaration(parameter) ? parameter.getInitializer() : undefined);
    }
    return undefined;
  };
}

export function argumentFor(raw: Node, frame: Frame): Node {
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

export function resolveDeclarationOf(raw: Node): Node | undefined {
  const node = unwrapAwait(raw);
  return Node.isIdentifier(node) ? resolveDeclaration(node) : undefined;
}

/** `c`, `c.req` or `c.req.raw`, in this function or in one that called it; also a variable or parameter holding one of them. */
export function isRequestObject(raw: Node, frame: Frame, depth = 0): boolean {
  if (depth > 6) return false;
  const node = unwrapAwait(raw);
  if (Node.isPropertyAccessExpression(node)) return /^(req|raw)$/.test(node.getName()) && isRequestObject(node.getExpression(), frame, depth + 1);
  if (Node.isCallExpression(node)) {
    const callee = unwrapExpression(node.getExpression());
    return Node.isPropertyAccessExpression(callee) && callee.getName() === 'clone' && isRequestObject(callee.getExpression(), frame, depth + 1);
  }
  if (!Node.isIdentifier(node)) return false;
  for (let f: Frame | undefined = frame; f; f = f.caller) if (isContext(node, f)) return true;
  const decl = resolveDeclaration(node);
  const value = decl && (Node.isParameterDeclaration(decl) ? parameterArguments(frame)(decl) : Node.isVariableDeclaration(decl) ? decl.getInitializer() : undefined);
  return !!value && isRequestObject(value, frame, depth + 1);
}

/** The initializer a variable, or a destructured name, is taken from. */
export function initializerOf(decl: Node | undefined): Node | undefined {
  if (decl && Node.isBindingElement(decl)) {
    // One level only: `const { fields } = value`
    const variable = decl.getParent().getParent();
    return Node.isVariableDeclaration(variable) ? variable.getInitializer() : undefined;
  }
  return getValueExpression(decl);
}

export function unwrapAwait(raw: Node): Node {
  let node = unwrapExpression(raw);
  while (Node.isAwaitExpression(node)) node = unwrapExpression(node.getExpression());
  return node;
}

export function isAssertion(node: Node | undefined): boolean {
  return Node.isParenthesizedExpression(node) || Node.isAsExpression(node) || Node.isNonNullExpression(node) || Node.isSatisfiesExpression(node);
}

/** `await schema.safeParseAsync(x)` for the call inside it. */
export function outermostAwait(node: Node): Node {
  let current = node;
  while (Node.isAwaitExpression(current.getParent()) || isAssertion(current.getParent())) current = current.getParent()!;
  return current;
}

/** `form.get('x') as File` for the call inside it. */
export function outermostAssertion(node: Node): Node {
  let current = node;
  while (isAssertion(current.getParent())) current = current.getParent()!;
  return current;
}
