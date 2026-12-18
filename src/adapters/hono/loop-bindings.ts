import { Node } from 'ts-morph';
import {
  unwrapExpression,
  resolveDeclaration,
  getValueExpression,
  getPropertyName,
  evaluateStatic,
  evaluateStaticString,
  nodeKey
} from '../../core/ast-utils';

/**
 * Static expansion of routes registered in loops, the usual way modular apps register their modules:
 *
 *   for (const m of modules) app.route(m.path, m.router)
 *   modules.forEach(({ path, router }) => app.route(path, router))
 *   for (const [path, router] of Object.entries(routers)) app.route(`/${path}`, router)
 *
 * Works when the iterated value is a constant array literal (or `Object.entries/values/keys` of a constant
 * object literal), possibly imported from another file. Each iteration yields an environment mapping the loop
 * variables to the expressions of that element, which is then used to evaluate the registration's arguments.
 */

/** A value bound to a loop variable: an expression, a literal string (object key) or a tuple. */
export type BoundValue = Node | string | BoundValue[];
/** binding declaration key (variable / binding element / parameter) -> value, `undefined` = unknown */
export type LoopEnv = Map<string, BoundValue | undefined>;

export type LoopExpansion =
  | { kind: 'none' }
  | { kind: 'expanded'; envs: LoopEnv[] }
  | { kind: 'unresolvable'; reason: string };

const ITERATION_METHODS = new Set(['forEach', 'map', 'flatMap']);
const MAX_ITERATIONS = 500;

interface Loop {
  binding: Node; // Identifier | ObjectBindingPattern | ArrayBindingPattern
  source: Node;
}

/**
 * Finds the loops enclosing `call` and, if any of `uses` reads a loop variable, expands them.
 * `kind: 'none'` means the expressions do not depend on a loop, so they can be evaluated as written.
 */
export function expandLoops(call: Node, uses: Node[]): LoopExpansion {
  const loops = enclosingLoops(call);
  if (!loops.length) return { kind: 'none' };

  const bindingKeys = new Set<string>();
  for (const loop of loops) collectBindingKeys(loop.binding, bindingKeys);
  if (!uses.some(u => referencesAny(u, bindingKeys))) return { kind: 'none' };

  let envs: LoopEnv[] = [new Map()];
  for (const loop of loops) {
    const next: LoopEnv[] = [];
    for (const env of envs) {
      const elements = iterationElements(loop.source, env);
      if (!elements) {
        return {
          kind: 'unresolvable',
          reason: `Registered in a loop over \`${truncate(loop.source.getText())}\`, which is not a constant array or object`
        };
      }
      for (const element of elements) {
        const inner = new Map(env);
        bindPattern(loop.binding, element, inner);
        next.push(inner);
        if (next.length > MAX_ITERATIONS) return { kind: 'unresolvable', reason: `Loop has more than ${MAX_ITERATIONS} iterations` };
      }
    }
    envs = next;
  }
  return { kind: 'expanded', envs };
}

/** Evaluates `expr` with loop variables replaced by their bound values. `undefined` = not statically known. */
export function bindValue(expr: Node, env: LoopEnv): BoundValue | undefined {
  if (!env.size || !referencesAny(expr, new Set(env.keys()))) return expr;
  const node = unwrapExpression(expr);

  if (Node.isIdentifier(node)) {
    const key = bindingKeyOf(node);
    return key !== undefined && env.has(key) ? env.get(key) : node;
  }
  if (Node.isPropertyAccessExpression(node)) {
    return member(bindValue(node.getExpression(), env), node.getName());
  }
  if (Node.isElementAccessExpression(node)) {
    const arg = node.getArgumentExpression();
    const key = arg ? asStatic(bindValue(arg, env)) : undefined;
    return key === undefined ? undefined : member(bindValue(node.getExpression(), env), key);
  }
  if (Node.isTemplateExpression(node)) {
    let out = node.getHead().getLiteralText();
    for (const span of node.getTemplateSpans()) {
      const part = asStatic(bindValue(span.getExpression(), env));
      if (part === undefined) return undefined;
      out += String(part) + span.getLiteral().getLiteralText();
    }
    return out;
  }
  if (Node.isBinaryExpression(node) && node.getOperatorToken().getText() === '+') {
    const left = asStatic(bindValue(node.getLeft(), env));
    const right = asStatic(bindValue(node.getRight(), env));
    if (left === undefined || right === undefined) return undefined;
    return typeof left === 'number' && typeof right === 'number' ? String(left + right) : String(left) + String(right);
  }
  return undefined;
}

/** The static string/number value of a bound value. */
export function asStatic(value: BoundValue | undefined): string | number | undefined {
  if (value === undefined || Array.isArray(value)) return undefined;
  if (typeof value === 'string') return value;
  const v = evaluateStatic(value);
  return typeof v === 'string' || typeof v === 'number' ? v : undefined;
}

export function asString(value: BoundValue | undefined): string | undefined {
  if (typeof value === 'string') return value;
  return value instanceof Node ? evaluateStaticString(value) : undefined;
}

// ---------------------------------------------------------------------------

function enclosingLoops(call: Node): Loop[] {
  const loops: Loop[] = [];
  let child: Node = call;
  for (let parent = call.getParent(); parent && !Node.isSourceFile(parent); child = parent, parent = parent.getParent()) {
    if ((Node.isForOfStatement(parent) || Node.isForInStatement(parent)) && parent.getStatement() === child) {
      const init = parent.getInitializer();
      const decl = Node.isVariableDeclarationList(init) ? init.getDeclarations()[0] : undefined;
      if (!decl) continue;
      const source = Node.isForInStatement(parent) ? keysOf(parent.getExpression()) : parent.getExpression();
      loops.unshift({ binding: decl.getNameNode(), source });
      continue;
    }
    if ((Node.isArrowFunction(parent) || Node.isFunctionExpression(parent))) {
      const host = parent.getParent();
      if (!Node.isCallExpression(host) || host.getArguments()[0] !== parent) continue;
      const callee = unwrapExpression(host.getExpression());
      if (!Node.isPropertyAccessExpression(callee) || !ITERATION_METHODS.has(callee.getName())) continue;
      const param = parent.getParameters()[0];
      if (param) loops.unshift({ binding: param.getNameNode(), source: callee.getExpression() });
    }
  }
  return loops;
}

/** `for (const k in obj)` iterates the keys: modelled as a marker the element resolver understands. */
const FOR_IN_SOURCES = new WeakSet<Node>();
function keysOf(expr: Node): Node {
  FOR_IN_SOURCES.add(expr);
  return expr;
}

function iterationElements(source: Node, env: LoopEnv): BoundValue[] | undefined {
  const keysOnly = FOR_IN_SOURCES.has(source);
  const bound = bindValue(source, env);
  if (!(bound instanceof Node)) return Array.isArray(bound) ? bound : undefined;
  const node = valueOf(bound);
  if (!node) return undefined;

  if (keysOnly) return Node.isObjectLiteralExpression(node) ? entriesOf(node)?.map(([k]) => k) : undefined;

  if (Node.isArrayLiteralExpression(node)) {
    const out: BoundValue[] = [];
    for (const el of node.getElements()) {
      if (Node.isSpreadElement(el)) {
        const spread = iterationElements(el.getExpression(), env);
        if (!spread) return undefined;
        out.push(...spread);
      } else if (!Node.isOmittedExpression(el)) {
        out.push(el);
      }
    }
    return out;
  }

  // Object.entries(x) / Object.values(x) / Object.keys(x)
  if (Node.isCallExpression(node)) {
    const callee = unwrapExpression(node.getExpression());
    const arg = node.getArguments()[0];
    if (!arg || !Node.isPropertyAccessExpression(callee) || callee.getExpression().getText() !== 'Object') return undefined;
    const target = bindValue(arg, env);
    const object = target instanceof Node ? valueOf(target) : undefined;
    if (!object || !Node.isObjectLiteralExpression(object)) return undefined;
    const entries = entriesOf(object);
    if (!entries) return undefined;
    switch (callee.getName()) {
      case 'entries': return entries.map(([k, v]) => [k, v]);
      case 'values': return entries.map(([, v]) => v);
      case 'keys': return entries.map(([k]) => k);
    }
  }
  return undefined;
}

/** Follows constants and imports to the expression that defines a value. */
function valueOf(expr: Node): Node | undefined {
  let node = unwrapExpression(expr);
  for (let i = 0; i < 20 && (Node.isIdentifier(node) || Node.isPropertyAccessExpression(node)); i++) {
    const value = getValueExpression(resolveDeclaration(node));
    if (!value) return undefined;
    node = unwrapExpression(value);
  }
  return node;
}

function entriesOf(object: Node): [string, Node][] | undefined {
  if (!Node.isObjectLiteralExpression(object)) return undefined;
  const out: [string, Node][] = [];
  for (const prop of object.getProperties()) {
    const key = getPropertyName(prop);
    if (key === undefined) return undefined;
    if (Node.isPropertyAssignment(prop)) out.push([key, prop.getInitializerOrThrow()]);
    else if (Node.isShorthandPropertyAssignment(prop)) out.push([key, prop.getNameNode()]);
    else return undefined; // spreads, methods, accessors
  }
  return out;
}

function member(value: BoundValue | undefined, key: string | number): BoundValue | undefined {
  if (value === undefined || typeof value === 'string') return undefined;
  if (Array.isArray(value)) return typeof key === 'number' || /^\d+$/.test(key) ? value[Number(key)] : undefined;
  const node = valueOf(value);
  if (!node) return undefined;
  if (Node.isArrayLiteralExpression(node)) {
    const el = typeof key === 'number' || /^\d+$/.test(String(key)) ? node.getElements()[Number(key)] : undefined;
    return el && !Node.isSpreadElement(el) && !Node.isOmittedExpression(el) ? el : undefined;
  }
  if (Node.isObjectLiteralExpression(node)) {
    // the last matching property wins, as at runtime; give up on spreads that might override it
    const props = node.getProperties();
    for (let i = props.length - 1; i >= 0; i--) {
      const prop = props[i];
      if (Node.isSpreadAssignment(prop)) return undefined;
      if (getPropertyName(prop) !== String(key)) continue;
      if (Node.isPropertyAssignment(prop)) return prop.getInitializerOrThrow();
      if (Node.isShorthandPropertyAssignment(prop)) return prop.getNameNode();
      return undefined;
    }
  }
  return undefined;
}

function bindPattern(pattern: Node, value: BoundValue | undefined, env: LoopEnv): void {
  if (Node.isIdentifier(pattern)) {
    env.set(nodeKey(pattern.getParentOrThrow()), value);
    return;
  }
  if (Node.isObjectBindingPattern(pattern)) {
    for (const el of pattern.getElements()) {
      if (el.getDotDotDotToken()) { bindUnknown(el.getNameNode(), env); continue; }
      const propNode = el.getPropertyNameNode();
      const key = propNode ? (Node.isComputedPropertyName(propNode) ? undefined : getPropertyName(el) ?? propNode.getText().replace(/^['"]|['"]$/g, '')) : el.getName();
      bindPattern(el.getNameNode(), key === undefined ? undefined : member(value, key), env);
    }
    return;
  }
  if (Node.isArrayBindingPattern(pattern)) {
    pattern.getElements().forEach((el, i) => {
      if (Node.isBindingElement(el)) {
        if (el.getDotDotDotToken()) bindUnknown(el.getNameNode(), env);
        else bindPattern(el.getNameNode(), member(value, i), env);
      }
    });
  }
}

function bindUnknown(pattern: Node, env: LoopEnv): void {
  const keys = new Set<string>();
  collectBindingKeys(pattern, keys);
  for (const key of keys) env.set(key, undefined);
}

function collectBindingKeys(pattern: Node, out: Set<string>): void {
  if (Node.isIdentifier(pattern)) out.add(nodeKey(pattern.getParentOrThrow()));
  else if (Node.isObjectBindingPattern(pattern) || Node.isArrayBindingPattern(pattern)) {
    for (const el of pattern.getElements()) if (Node.isBindingElement(el)) collectBindingKeys(el.getNameNode(), out);
  }
}

function bindingKeyOf(identifier: Node): string | undefined {
  try {
    const decl = identifier.getSymbol()?.getDeclarations()[0];
    return decl ? nodeKey(decl) : undefined;
  } catch {
    return undefined;
  }
}

function referencesAny(expr: Node, keys: Set<string>): boolean {
  const check = (n: Node) => Node.isIdentifier(n) && keys.has(bindingKeyOf(n) ?? '');
  if (check(expr)) return true;
  let found = false;
  expr.forEachDescendant((n, traversal) => {
    if (check(n)) { found = true; traversal.stop(); }
  });
  return found;
}

function truncate(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ');
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
}
