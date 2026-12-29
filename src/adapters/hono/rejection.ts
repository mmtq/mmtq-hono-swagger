import { Node, SyntaxKind } from 'ts-morph';
import type { ConditionalExpression, Expression, IfStatement } from 'ts-morph';
import { unwrapExpression, resolveDeclaration, isFunctionLike, statusesPassedTo } from '../../core/ast-utils';
import { isAssertion, isContext, outermostAwait } from './frame';
import type { Frame } from './frame';
import { statusSetBefore, webResponseStatuses } from './response-status';

/**
 * What a value is in the case that is looked at: an input that is missing, a check that failed, ...
 * `no-file` is a form entry that should be a file: missing, or a text when the code only checks for that.
 */
export type State = 'missing' | 'no-file' | 'file' | 'object' | 'true' | 'false';
/** The state of the nodes that hold the value; undefined for every other node. */
export type StateOf = (node: Node) => State | undefined;

// ---------------------------------------------------------------------------
// Does the request end with an error?
// ---------------------------------------------------------------------------

/** `safeParse` only makes an input mandatory when a failed result ends the request. */
export function failedCheckEndsRequest(call: Node, frame: Frame): boolean {
  const holder = outermostAwait(call);
  const parent = holder.getParent();
  const failed = (name: string): State | undefined => (name === 'success' ? 'false' : name === 'error' ? 'object' : undefined);

  // `if (!schema.safeParse(value).success) ...`
  if (Node.isPropertyAccessExpression(parent)) return endsRequest(frame, node => (node === parent ? failed(parent.getName()) : undefined));
  if (!Node.isVariableDeclaration(parent)) return false;
  return endsRequest(frame, node => {
    // `result.success`, or `success` in `const { success, error } = ...`
    if (Node.isPropertyAccessExpression(node)) return resolveDeclaration(node.getExpression()) === parent ? failed(node.getName()) : undefined;
    const decl = Node.isIdentifier(node) ? resolveDeclaration(node) : undefined;
    if (!Node.isBindingElement(decl) || decl.getParent().getParent() !== parent) return undefined;
    return failed(decl.getPropertyNameNode()?.getText() ?? decl.getName());
  }, { after: parent });
}

/** `try { schema.parse(...) } catch { fallback }`, here or around the call to a helper: a bad value is accepted. */
export function failureIsCaught(call: Node, frame: Frame): boolean {
  for (let node: Node | undefined = call; node && node !== frame.fn; node = node.getParent()) {
    const parent = node.getParent();
    if (!Node.isTryStatement(parent) || parent.getTryBlock() !== node) continue;
    const handler = parent.getCatchClause()?.getBlock();
    if (handler) return !fails(handler, frame, true);
  }
  return !!frame.caller && !!frame.call && failureIsCaught(frame.call, frame.caller);
}

/**
 * Looks for a branch that is taken in the given state and fails: `if (!ok) throw ...`, `if (!ok) return c.json(..., 400)`,
 * `if (ok) return x; throw ...`, or `return ok ? x : c.json(..., 400)`.
 * With `always`, a branch that only fails under a further condition does not count.
 */
export function endsRequest(frame: Frame, stateOf: StateOf, { after, always = false }: { after?: Node; always?: boolean } = {}): boolean {
  return frame.fn.getDescendants().some(node => {
    if (!Node.isIfStatement(node) && !Node.isConditionalExpression(node)) return false;
    if (after && node.getStart() < after.getEnd()) return false;
    const holds = evaluate(conditionOf(node), stateOf);
    if (holds === undefined) return false;
    if (Node.isConditionalExpression(node)) {
      return isAnswer(node, frame) && answerFails(holds ? node.getWhenTrue() : node.getWhenFalse(), frame, true);
    }
    const branch = holds ? node.getThenStatement() : node.getElseStatement();
    if (branch) return fails(branch, frame, true, always);
    // What follows the `if` only runs in this state when the `if` itself returned
    return returns(node.getThenStatement(), frame) && node.getNextSiblings().some(next => fails(next, frame, false, always));
  });
}

function conditionOf(node: IfStatement | ConditionalExpression): Expression {
  return Node.isIfStatement(node) ? node.getExpression() : node.getCondition();
}

/** The outcome of a condition in the given state, or undefined when it also depends on something else. */
function evaluate(raw: Node, stateOf: StateOf): boolean | undefined {
  const node = unwrapExpression(raw);
  const state = stateOf(node);
  if (state) return !isMissing(state) && state !== 'false';
  if (Node.isPrefixUnaryExpression(node) && node.getOperatorToken() === SyntaxKind.ExclamationToken) return not(evaluate(node.getOperand(), stateOf));
  if (!Node.isBinaryExpression(node)) return undefined;

  switch (node.getOperatorToken().getKind()) {
    case SyntaxKind.BarBarToken: {
      const sides = [evaluate(node.getLeft(), stateOf), evaluate(node.getRight(), stateOf)];
      return sides.includes(true) ? true : sides.includes(undefined) ? undefined : false;
    }
    case SyntaxKind.AmpersandAmpersandToken: {
      const sides = [evaluate(node.getLeft(), stateOf), evaluate(node.getRight(), stateOf)];
      return sides.includes(false) ? false : sides.includes(undefined) ? undefined : true;
    }
    case SyntaxKind.InstanceOfKeyword: {
      const left = stateOf(unwrapExpression(node.getLeft()));
      return left && /^(File|Blob)$/.test(node.getRight().getText()) ? left === 'file' : undefined;
    }
    case SyntaxKind.EqualsEqualsEqualsToken:
    case SyntaxKind.EqualsEqualsToken:
      return equals(node.getLeft(), node.getRight(), stateOf);
    case SyntaxKind.ExclamationEqualsEqualsToken:
    case SyntaxKind.ExclamationEqualsToken:
      return not(equals(node.getLeft(), node.getRight(), stateOf));
    default:
      return undefined;
  }
}

/** `file === null`, `result.success === false`, `typeof file === 'string'` */
function equals(rawLeft: Node, rawRight: Node, stateOf: StateOf): boolean | undefined {
  const left = unwrapExpression(rawLeft);
  const right = unwrapExpression(rawRight);
  if (Node.isTypeOfExpression(left)) {
    const state = stateOf(unwrapExpression(left.getExpression()));
    const type = Node.isStringLiteral(right) ? right.getLiteralValue() : undefined;
    return state && type === 'string' ? state === 'no-file' : undefined;
  }
  const state = stateOf(left);
  if (!state) return undefined;
  const text = right.getText();
  if (text === 'null' || text === 'undefined') return isMissing(state);
  if (text === 'true' || text === 'false') return state === text;
  // A value that is missing equals no string or number
  return isMissing(state) && (Node.isStringLiteral(right) || Node.isNumericLiteral(right)) ? false : undefined;
}

function isMissing(state: State): boolean {
  return state === 'missing' || state === 'no-file';
}

function not(value: boolean | undefined): boolean | undefined {
  return value === undefined ? undefined : !value;
}

/**
 * The statement throws, or returns an error response. A response without a visible status (`fail(c, 'bad')`) counts as
 * `unknownStatus`; `c.json(body)` is a 200.
 */
function fails(statement: Node, frame: Frame, unknownStatus: boolean, always = false): boolean {
  return (always ? direct(statement) : own(statement, frame)).some(node => {
    if (Node.isThrowStatement(node)) return true;
    const answer = Node.isReturnStatement(node) ? node.getExpression() : undefined;
    return !!answer && answerFails(answer, frame, unknownStatus);
  });
}

function answerFails(answer: Node, frame: Frame, unknownStatus: boolean): boolean {
  const isError = (statuses: number[]) => statuses.some(status => status >= 400);
  return [answer, ...answer.getDescendants()].some(node => {
    const web = webResponseStatuses(node);
    if (web) return isError(web);
    if (!Node.isCallExpression(node)) return false;
    const callee = unwrapExpression(node.getExpression());
    const onContext = Node.isPropertyAccessExpression(callee) && isContext(callee.getExpression(), frame);
    if (onContext && callee.getName() === 'notFound') return true;
    if (!onContext && !node.getArguments().some(a => isContext(a, frame))) return false;
    const passed = statusesPassedTo(node);
    if (passed.length) return isError(passed);
    // `c.status(400); return c.json(...)`
    return onContext ? isError(statusSetBefore(frame.fn, n => isContext(n, frame), node) ?? []) : unknownStatus;
  });
}

function returns(statement: Node, frame: Frame): boolean {
  return own(statement, frame).some(node => Node.isReturnStatement(node));
}

/** Is the ternary what the function returns? */
function isAnswer(ternary: ConditionalExpression, frame: Frame): boolean {
  let node: Node = ternary;
  for (let parent = node.getParent(); parent; parent = node.getParent()) {
    const passesOn = isAssertion(parent) || Node.isAwaitExpression(parent) || (Node.isConditionalExpression(parent) && parent.getCondition() !== node);
    if (!passesOn) return parent === frame.fn || (Node.isReturnStatement(parent) && parent.getFirstAncestor(isFunctionLike) === frame.fn);
    node = parent;
  }
  return false;
}

/** The statement and what is inside it, without nested functions. */
function own(statement: Node, frame: Frame): Node[] {
  return [statement, ...statement.getDescendants()].filter(node => node.getFirstAncestor(isFunctionLike) === frame.fn);
}

/** The statement, or the statements of a block: what runs whenever the statement does. */
function direct(statement: Node): Node[] {
  return Node.isBlock(statement) ? statement.getStatements() : [statement];
}

// ---------------------------------------------------------------------------
// Does the code run at all?
// ---------------------------------------------------------------------------

/** A condition that decides whether a node runs: it only does when the condition is `needed`. A `case` has no condition to evaluate. */
interface Guard {
  condition?: Node;
  needed: boolean;
  frame: Frame;
}

/** Is the call left out in the given state, e.g. `if (raw) schema.parse(raw)` when `raw` is missing? */
export function isSkipped(call: Node, frame: Frame, stateOf: (frame: Frame) => StateOf): boolean {
  return guardsOf(call, frame).some(guard => guard.condition && evaluate(guard.condition, stateOf(guard.frame)) === !guard.needed);
}

/** Does the call only run under some condition, whatever it is? */
export function isConditional(call: Node, frame: Frame): boolean {
  return guardsOf(call, frame).length > 0;
}

/** The conditions around a node and the early returns before it, here and where a helper was called. An early return that fails does not count. */
function guardsOf(from: Node, frame: Frame): Guard[] {
  const guards: Guard[] = [];
  const add = (condition: Node | undefined, needed: boolean) => guards.push({ condition, needed, frame });
  for (let node = from; node !== frame.fn; ) {
    const parent = node.getParent();
    if (!parent) break;
    if (Node.isIfStatement(parent) && node !== parent.getExpression()) add(parent.getExpression(), node === parent.getThenStatement());
    if (Node.isConditionalExpression(parent) && node !== parent.getCondition()) add(parent.getCondition(), node === parent.getWhenTrue());
    if (Node.isBinaryExpression(parent) && node === parent.getRight()) {
      const operator = parent.getOperatorToken().getKind();
      if (operator === SyntaxKind.AmpersandAmpersandToken) add(parent.getLeft(), true);
      if (operator === SyntaxKind.BarBarToken) add(parent.getLeft(), false);
    }
    if (Node.isCaseClause(parent) || Node.isDefaultClause(parent)) add(undefined, true);
    if (Node.isStatement(node)) {
      for (const earlier of node.getPreviousSiblings()) {
        if (!Node.isIfStatement(earlier)) continue;
        if (leaves(earlier.getThenStatement(), frame)) add(earlier.getExpression(), false);
        const otherwise = earlier.getElseStatement();
        if (otherwise && leaves(otherwise, frame)) add(earlier.getExpression(), true);
      }
    }
    node = parent;
  }
  return frame.caller && frame.call ? [...guards, ...guardsOf(frame.call, frame.caller)] : guards;
}

/** Returns without an error. */
function leaves(statement: Node, frame: Frame): boolean {
  return direct(statement).some(node => Node.isReturnStatement(node) && node.getFirstAncestor(isFunctionLike) === frame.fn) && !fails(statement, frame, true, true);
}
