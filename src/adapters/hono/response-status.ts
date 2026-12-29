import { Node, SyntaxKind } from 'ts-morph';
import type { ObjectLiteralExpression } from 'ts-morph';
import { literalValuesOfType } from '../../core/type-to-schema';
import { unwrapExpression, resolveDeclaration, getValueExpression, evaluateStatic, getPropertyName } from '../../core/ast-utils';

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

/**
 * What was set on the context earlier in a block that also holds the response: `c.status(201); return c.json(body)`.
 * `fn` is the function both are in.
 */
export function setBefore<T>(fn: Node, isCtx: (node: Node) => boolean, call: Node, method: string, read: (args: Node[]) => T | undefined): T | undefined {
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
}

export function statusSetBefore(fn: Node, isCtx: (node: Node) => boolean, call: Node): number[] | undefined {
  return setBefore(fn, isCtx, call, 'status', args => statusesOf(args[0]));
}

/** The web standard `Response`, not a class of the same name. */
export function isWebResponse(raw: Node): boolean {
  const node = unwrapExpression(raw);
  if (!Node.isIdentifier(node) || node.getText() !== 'Response') return false;
  const decl = resolveDeclaration(node);
  return !decl || decl.getSourceFile().isDeclarationFile();
}

/** The statuses of `new Response(body, init)` or `Response.json(data, init)`; undefined for any other node. */
export function webResponseStatuses(node: Node): number[] | undefined {
  if (!Node.isNewExpression(node) && !Node.isCallExpression(node)) return undefined;
  const callee = unwrapExpression(node.getExpression());
  const isJson = Node.isCallExpression(node) && Node.isPropertyAccessExpression(callee) && callee.getName() === 'json' && isWebResponse(callee.getExpression());
  if (!isJson && !(Node.isNewExpression(node) && isWebResponse(callee))) return undefined;
  return statusesOf(propertyOf(node.getArguments()[1], 'status')) ?? [200];
}

/** The value of an object literal's property, also when the object is a `const`. */
export function propertyOf(raw: Node | undefined, name: string): Node | undefined {
  const object = objectLiteral(raw);
  const prop = object?.getProperties().find(p => getPropertyName(p)?.toLowerCase() === name);
  if (!prop) return undefined;
  return Node.isPropertyAssignment(prop) ? prop.getInitializer() : Node.isShorthandPropertyAssignment(prop) ? prop.getNameNode() : undefined;
}

export function objectLiteral(raw: Node | undefined): ObjectLiteralExpression | undefined {
  let node = raw && unwrapExpression(raw);
  if (Node.isIdentifier(node)) {
    const value = getValueExpression(resolveDeclaration(node));
    node = value && unwrapExpression(value);
  }
  return Node.isObjectLiteralExpression(node) ? node : undefined;
}
