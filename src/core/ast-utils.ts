import { Node, SyntaxKind, VariableDeclarationKind } from 'ts-morph';
import type { CallExpression, Symbol as MorphSymbol } from 'ts-morph';

/**
 * Strips syntax that does not change the runtime value of an expression:
 * parentheses, `as` / `satisfies` / `!` / `<T>x` assertions.
 */
export function unwrapExpression(node: Node): Node {
  let current: Node = node;
  for (let i = 0; i < 50; i++) {
    if (
      Node.isParenthesizedExpression(current) ||
      Node.isAsExpression(current) ||
      Node.isSatisfiesExpression(current) ||
      Node.isNonNullExpression(current) ||
      Node.isTypeAssertion(current)
    ) {
      current = current.getExpression();
      continue;
    }
    break;
  }
  return current;
}

/** A stable identity for a node, usable as a Map key across the whole run. */
export function nodeKey(node: Node): string {
  return `${node.getSourceFile().getFilePath()}#${node.getStart()}`;
}

/** Follows import/export aliases to the symbol that actually declares the value. */
export function resolveSymbol(symbol: MorphSymbol | undefined): MorphSymbol | undefined {
  if (!symbol) return undefined;
  try {
    if (symbol.isAlias()) {
      const aliased = symbol.getAliasedSymbol();
      if (aliased) return aliased;
    }
  } catch {
    // Unresolvable alias (e.g. missing module) – fall back to the local symbol.
  }
  return symbol;
}

/**
 * Resolves an identifier (or property access) to the declaration node of the value it refers to,
 * following imports, re-exports and `export default x`.
 */
export function resolveDeclaration(node: Node, depth = 0): Node | undefined {
  if (depth > 20) return undefined;
  const target = unwrapExpression(node);
  let symbol: MorphSymbol | undefined;
  try {
    const parent = target.getParent();
    if (Node.isPropertyAccessExpression(target)) {
      symbol = target.getNameNode().getSymbol();
    } else if (parent && Node.isShorthandPropertyAssignment(parent) && parent.getNameNode() === target) {
      // `{ data }`: the identifier's own symbol is the property; we want the variable it reads
      symbol = target.getProject().getTypeChecker().getShorthandAssignmentValueSymbol(parent);
    } else {
      symbol = target.getSymbol();
    }
  } catch {
    return undefined;
  }
  const resolved = resolveSymbol(symbol);
  if (!resolved) return undefined;

  const declarations = resolved.getDeclarations();
  // Prefer a declaration with a value (variable with initializer, function, ...)
  let decl =
    declarations.find(d => Node.isVariableDeclaration(d) && d.getInitializer()) ??
    declarations.find(d => !Node.isInterfaceDeclaration(d) && !Node.isTypeAliasDeclaration(d)) ??
    declarations[0];
  if (!decl) return undefined;

  // `x.prop` resolving to a property of an object literal is only trustworthy when `x` really holds that
  // literal. For a loop variable or a parameter the checker points at *some* literal (e.g. the first array
  // element), which would silently produce wrong values.
  if (Node.isPropertyAccessExpression(target)) {
    const literal = decl.getParent();
    if (
      Node.isObjectLiteralExpression(literal) &&
      (Node.isPropertyAssignment(decl) || Node.isShorthandPropertyAssignment(decl) || Node.isMethodDeclaration(decl)) &&
      !receiverHolds(target.getExpression(), literal, depth)
    ) {
      return undefined;
    }
  }

  // `export default app` / `export = app`
  if (Node.isExportAssignment(decl)) {
    const expr = unwrapExpression(decl.getExpression());
    if (Node.isIdentifier(expr) || Node.isPropertyAccessExpression(expr)) {
      return resolveDeclaration(expr, depth + 1) ?? decl;
    }
    return decl;
  }
  // `export { x as default }` that was not fully resolved
  if (Node.isExportSpecifier(decl) || Node.isImportSpecifier(decl) || Node.isImportClause(decl)) {
    return decl;
  }
  return decl;
}

function receiverHolds(receiver: Node, literal: Node, depth: number): boolean {
  const r = unwrapExpression(receiver);
  if (r === literal) return true;
  if (!Node.isIdentifier(r) && !Node.isPropertyAccessExpression(r)) return false;
  const value = getValueExpression(resolveDeclaration(r, depth + 1));
  return !!value && unwrapExpression(value) === literal;
}

/**
 * For a declaration produced by resolveDeclaration, returns the expression that produced its value
 * (initializer of a variable, expression of `export default <expr>`, property initializer).
 */
export function getValueExpression(decl: Node | undefined): Node | undefined {
  if (!decl) return undefined;
  if (Node.isVariableDeclaration(decl)) return decl.getInitializer();
  if (Node.isExportAssignment(decl)) return decl.getExpression();
  if (Node.isPropertyAssignment(decl)) return decl.getInitializer();
  if (Node.isShorthandPropertyAssignment(decl)) {
    const inner = resolveDeclaration(decl.getNameNode());
    return inner && inner !== decl ? getValueExpression(inner) : undefined;
  }
  return undefined;
}

export interface ImportInfo {
  /** Module specifier, e.g. 'hono/jwt' */
  module: string;
  /** Name exported by the module ('default' for default imports, '*' for namespaces) */
  importedName: string;
}

/**
 * If the identifier refers to an import, returns where it was imported from.
 * Works on the *local* symbol, so `import { jwt as verify } from 'hono/jwt'` yields `{ module: 'hono/jwt', importedName: 'jwt' }`.
 */
export function getImportInfo(identifier: Node): ImportInfo | undefined {
  if (!Node.isIdentifier(identifier)) return undefined;
  let symbol: MorphSymbol | undefined;
  try {
    symbol = identifier.getSymbol();
  } catch {
    return undefined;
  }
  if (!symbol) return undefined;
  for (const decl of symbol.getDeclarations()) {
    if (Node.isImportSpecifier(decl)) {
      const importDecl = decl.getImportDeclaration();
      return {
        module: importDecl.getModuleSpecifierValue(),
        importedName: decl.getName()
      };
    }
    if (Node.isImportClause(decl)) {
      const importDecl = decl.getParentOrThrow();
      if (Node.isImportDeclaration(importDecl)) {
        return { module: importDecl.getModuleSpecifierValue(), importedName: 'default' };
      }
    }
    if (Node.isNamespaceImport(decl)) {
      const importDecl = decl.getFirstAncestorByKind(SyntaxKind.ImportDeclaration);
      if (importDecl) return { module: importDecl.getModuleSpecifierValue(), importedName: '*' };
    }
  }
  return undefined;
}

/** Candidate names a callee can be matched by: local name, original imported name, and full dotted text. */
export function getCalleeNames(callee: Node): string[] {
  const names = new Set<string>();
  const target = unwrapExpression(callee);
  if (Node.isIdentifier(target)) {
    names.add(target.getText());
    const info = getImportInfo(target);
    if (info && info.importedName !== 'default' && info.importedName !== '*') names.add(info.importedName);
  } else if (Node.isPropertyAccessExpression(target)) {
    names.add(target.getText().replace(/\s+/g, ''));
    names.add(target.getName());
  }
  return [...names];
}

// ---------------------------------------------------------------------------
// Static evaluation
// ---------------------------------------------------------------------------

export type StaticValue = string | number | boolean | null | StaticValue[] | { [key: string]: StaticValue };

const NOT_STATIC = Symbol('not-static');
type EvalResult = StaticValue | typeof NOT_STATIC;
type ArgumentLookup = (parameter: Node) => Node | undefined;

/**
 * Evaluates an expression whose value can be known at build time:
 * literals, arrays/objects of literals, template strings, string concatenation,
 * `const` variables (also across imports), enum members and `as const` objects.
 * Returns `undefined` when the value is not statically known.
 *
 * `argumentOf` gives the argument a function parameter was called with, when the caller is following a call.
 */
export function evaluateStatic(node: Node | undefined, argumentOf?: ArgumentLookup): StaticValue | undefined {
  if (!node) return undefined;
  const result = evaluate(node, 0, argumentOf);
  return result === NOT_STATIC ? undefined : result;
}

export function evaluateStaticString(node: Node | undefined, argumentOf?: ArgumentLookup): string | undefined {
  const value = evaluateStatic(node, argumentOf);
  return typeof value === 'string' ? value : undefined;
}

export function evaluateStaticNumber(node: Node | undefined, argumentOf?: ArgumentLookup): number | undefined {
  const value = evaluateStatic(node, argumentOf);
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '' && !isNaN(Number(value))) return Number(value);
  return undefined;
}

function evaluate(raw: Node, depth: number, argumentOf?: ArgumentLookup): EvalResult {
  if (depth > 25) return NOT_STATIC;
  const node = unwrapExpression(raw);

  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) return node.getLiteralValue();
  if (Node.isNumericLiteral(node)) return node.getLiteralValue();
  if (node.getKind() === SyntaxKind.TrueKeyword) return true;
  if (node.getKind() === SyntaxKind.FalseKeyword) return false;
  if (node.getKind() === SyntaxKind.NullKeyword) return null;
  if (Node.isRegularExpressionLiteral(node)) return node.getText();

  if (Node.isPrefixUnaryExpression(node)) {
    const operand = evaluate(node.getOperand(), depth + 1, argumentOf);
    if (node.getOperatorToken() === SyntaxKind.ExclamationToken) return operand === NOT_STATIC ? NOT_STATIC : !operand;
    if (typeof operand === 'number') {
      if (node.getOperatorToken() === SyntaxKind.MinusToken) return -operand;
      if (node.getOperatorToken() === SyntaxKind.PlusToken) return operand;
    }
    return NOT_STATIC;
  }

  if (Node.isTemplateExpression(node)) {
    let out = node.getHead().getLiteralText();
    for (const span of node.getTemplateSpans()) {
      const value = evaluate(span.getExpression(), depth + 1, argumentOf);
      if (value === NOT_STATIC || (typeof value === 'object' && value !== null)) return NOT_STATIC;
      out += String(value) + span.getLiteral().getLiteralText();
    }
    return out;
  }

  if (Node.isBinaryExpression(node) && node.getOperatorToken().getKind() === SyntaxKind.PlusToken) {
    const left = evaluate(node.getLeft(), depth + 1, argumentOf);
    const right = evaluate(node.getRight(), depth + 1, argumentOf);
    if (left === NOT_STATIC || right === NOT_STATIC) return NOT_STATIC;
    if (typeof left === 'number' && typeof right === 'number') return left + right;
    if ((typeof left === 'string' || typeof left === 'number') && (typeof right === 'string' || typeof right === 'number')) {
      return String(left) + String(right);
    }
    return NOT_STATIC;
  }

  if (Node.isBinaryExpression(node)) {
    // `mode === 'admin'`
    const operator = node.getOperatorToken().getKind();
    if (operator === SyntaxKind.EqualsEqualsEqualsToken || operator === SyntaxKind.ExclamationEqualsEqualsToken) {
      const left = evaluate(node.getLeft(), depth + 1, argumentOf);
      const right = evaluate(node.getRight(), depth + 1, argumentOf);
      const comparable = (value: EvalResult) => value === null || ['string', 'number', 'boolean'].includes(typeof value);
      if (!comparable(left) || !comparable(right)) return NOT_STATIC;
      return (left === right) === (operator === SyntaxKind.EqualsEqualsEqualsToken);
    }
  }

  if (Node.isArrayLiteralExpression(node)) {
    const out: StaticValue[] = [];
    for (const el of node.getElements()) {
      if (Node.isSpreadElement(el)) {
        const spread = evaluate(el.getExpression(), depth + 1, argumentOf);
        if (!Array.isArray(spread)) return NOT_STATIC;
        out.push(...spread);
        continue;
      }
      const value = evaluate(el, depth + 1, argumentOf);
      if (value === NOT_STATIC) return NOT_STATIC;
      out.push(value);
    }
    return out;
  }

  if (Node.isObjectLiteralExpression(node)) {
    const out: { [key: string]: StaticValue } = {};
    for (const prop of node.getProperties()) {
      if (Node.isPropertyAssignment(prop)) {
        const key = getPropertyName(prop);
        const init = prop.getInitializer();
        if (key === undefined || !init) return NOT_STATIC;
        const value = evaluate(init, depth + 1, argumentOf);
        if (value === NOT_STATIC) return NOT_STATIC;
        out[key] = value;
      } else if (Node.isShorthandPropertyAssignment(prop)) {
        const value = evaluate(prop.getNameNode(), depth + 1, argumentOf);
        if (value === NOT_STATIC) return NOT_STATIC;
        out[prop.getName()] = value;
      } else if (Node.isSpreadAssignment(prop)) {
        const value = evaluate(prop.getExpression(), depth + 1, argumentOf);
        if (!value || typeof value !== 'object' || Array.isArray(value)) return NOT_STATIC;
        Object.assign(out, value);
      } else {
        return NOT_STATIC;
      }
    }
    return out;
  }

  if (Node.isIdentifier(node) || Node.isPropertyAccessExpression(node) || Node.isElementAccessExpression(node)) {
    if (Node.isIdentifier(node) && node.getText() === 'undefined') return NOT_STATIC;

    // Property access on a statically known object: ROUTES.users, ROUTES['users']
    if (Node.isPropertyAccessExpression(node) || Node.isElementAccessExpression(node)) {
      const decl = Node.isPropertyAccessExpression(node) ? resolveDeclaration(node) : undefined;
      if (decl && Node.isEnumMember(decl)) {
        const value = decl.getValue();
        if (value !== undefined) return value;
      }
      if (decl && (Node.isPropertyAssignment(decl) || Node.isShorthandPropertyAssignment(decl))) {
        const init = getValueExpression(decl);
        if (init) {
          const value = evaluate(init, depth + 1, argumentOf);
          if (value !== NOT_STATIC) return value;
        }
      }
      const objectValue = evaluate(node.getExpression(), depth + 1, argumentOf);
      if (objectValue && typeof objectValue === 'object' && !Array.isArray(objectValue)) {
        const key = Node.isPropertyAccessExpression(node)
          ? node.getName()
          : evaluate(node.getArgumentExpressionOrThrow(), depth + 1, argumentOf);
        if (typeof key === 'string' && key in objectValue) return objectValue[key];
      }
    } else {
      const decl = resolveDeclaration(node);
      if (decl && (Node.isParameterDeclaration(decl) || Node.isBindingElement(decl))) {
        const argument = argumentOf?.(decl);
        if (argument) {
          const value = evaluate(argument, depth + 1, argumentOf);
          if (value !== NOT_STATIC) return value;
        }
      }
      if (decl && Node.isVariableDeclaration(decl)) {
        const list = decl.getParent();
        const isConst = Node.isVariableDeclarationList(list) && list.getDeclarationKind() === VariableDeclarationKind.Const;
        const init = decl.getInitializer();
        if (init && isConst) {
          const value = evaluate(init, depth + 1, argumentOf);
          if (value !== NOT_STATIC) return value;
        }
      }
    }
    return literalFromType(node);
  }

  return literalFromType(node);
}

/** Uses the type checker as a last resort: `const x = 'a' as const`, literal-typed parameters, etc. */
function literalFromType(node: Node): EvalResult {
  try {
    const type = node.getType();
    if (type.isStringLiteral() || type.isNumberLiteral()) {
      const value = type.getLiteralValue();
      if (typeof value === 'string' || typeof value === 'number') return value;
    }
    if (type.isBooleanLiteral()) return type.getText() === 'true';
  } catch {
    // ignore
  }
  return NOT_STATIC;
}

/** Returns the unquoted name of an object-literal property (`'x-api-key': ...` -> `x-api-key`). */
export function getPropertyName(prop: Node): string | undefined {
  if (
    Node.isPropertyAssignment(prop) ||
    Node.isShorthandPropertyAssignment(prop) ||
    Node.isMethodDeclaration(prop) ||
    Node.isPropertySignature(prop)
  ) {
    const nameNode = prop.getNameNode();
    if (Node.isIdentifier(nameNode) || Node.isPrivateIdentifier(nameNode)) return nameNode.getText();
    if (Node.isStringLiteral(nameNode) || Node.isNoSubstitutionTemplateLiteral(nameNode)) return nameNode.getLiteralValue();
    if (Node.isNumericLiteral(nameNode)) return String(nameNode.getLiteralValue());
    if (Node.isComputedPropertyName(nameNode)) {
      const value = evaluate(nameNode.getExpression(), 0);
      return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
    }
  }
  return undefined;
}

/** Location helper for diagnostics. */
export function describeLocation(node: Node): { sourceFile: string; sourceLine: number } {
  return { sourceFile: node.getSourceFile().getFilePath(), sourceLine: node.getStartLineNumber() };
}

/** True for function-like nodes that can act as Hono handlers/middleware. */
export function isFunctionLike(node: Node): boolean {
  return Node.isArrowFunction(node) || Node.isFunctionExpression(node) || Node.isFunctionDeclaration(node) || Node.isMethodDeclaration(node);
}

/** The function a callee refers to, if it is user code (not a library or declaration file). */
export function resolveFunction(callee: Node): Node | undefined {
  const target = unwrapExpression(callee);
  if (!Node.isIdentifier(target) && !Node.isPropertyAccessExpression(target)) return undefined;
  const decl = resolveDeclaration(target);
  if (!decl) return undefined;
  const fn = isFunctionLike(decl) ? decl : (() => {
    const value = getValueExpression(decl);
    return value && isFunctionLike(unwrapExpression(value)) ? unwrapExpression(value) : undefined;
  })();
  if (!fn) return undefined;
  const file = fn.getSourceFile();
  if (file.isDeclarationFile() || file.getFilePath().includes('/node_modules/')) return undefined;
  return fn;
}

/** Property and parameter names that hold an HTTP status. */
export const STATUS_NAMES = new Set(['status', 'statusCode', 'httpStatus', 'httpStatusCode']);

/**
 * Status codes written as literals in a helper call: `fail(c, 'x', 404)` or `ApiResponse(c, { code: 404, message })`
 * (object properties named status, statusCode or code).
 */
export function statusesPassedTo(call: CallExpression): number[] {
  const out: number[] = [];
  const isStatus = (v: unknown): v is number => typeof v === 'number' && v >= 100 && v <= 599;
  for (const arg of call.getArguments()) {
    const node = unwrapExpression(arg);
    if (Node.isObjectLiteralExpression(node)) {
      for (const prop of node.getProperties()) {
        if (!Node.isPropertyAssignment(prop) || !(STATUS_NAMES.has(prop.getName()) || prop.getName() === 'code')) continue;
        const value = prop.getInitializer() ? evaluateStatic(prop.getInitializer()!) : undefined;
        if (isStatus(value)) out.push(value);
      }
      continue;
    }
    const value = evaluateStatic(arg);
    if (isStatus(value)) out.push(value);
  }
  return out;
}
