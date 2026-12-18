import { Node, SyntaxKind } from 'ts-morph';
import type { CallExpression, TypeChecker } from 'ts-morph';
import type { IRSchema } from '../../core/ir';
import { extractZodSchemaWithMeta, getSchemaName } from '../../core/zod-extractor';
import type { ZodExtractContext } from '../../core/zod-extractor';
import {
  unwrapExpression,
  resolveDeclaration,
  getCalleeNames,
  evaluateStaticString
} from '../../core/ast-utils';

export type ValidatorTarget = 'json' | 'query' | 'header' | 'param' | 'form' | 'cookie';

export interface ExtractedValidator {
  target: ValidatorTarget;
  schema: IRSchema;
  /** The hook passed as the third argument, `zValidator('json', Schema, (result, c) => ...)`. */
  hook?: Node;
}

export interface ValidatorExtractOptions {
  zod?: ZodExtractContext;
  /** Function names treated as `zValidator(target, schema)`. Default: ['zValidator']. */
  validatorNames?: string[];
}

const TARGETS = new Set<ValidatorTarget>(['json', 'query', 'header', 'param', 'form', 'cookie']);

/**
 * Recognizes `zValidator('json', Schema)` and friends:
 *   - aliased imports: `import { zValidator as zv } from '@hono/zod-validator'`
 *   - custom wrappers: `const validate = (t, s) => zValidator(t, s, hook)`
 *   - stored validators: `const validateBody = zValidator('json', Schema)` used as `app.post('/', validateBody, ...)`
 */
export function extractValidator(
  callExpr: CallExpression,
  typeCheckerOrOptions?: TypeChecker | ValidatorExtractOptions,
  maybeOptions?: ValidatorExtractOptions
): ExtractedValidator | undefined {
  const options: ValidatorExtractOptions =
    maybeOptions ?? (typeCheckerOrOptions && !('getTypeAtLocation' in (typeCheckerOrOptions as object)) ? (typeCheckerOrOptions as ValidatorExtractOptions) : {});
  const names = new Set(['zValidator', ...(options.validatorNames ?? [])]);
  const match = matchValidatorCall(callExpr, names, 0);
  if (!match) return undefined;

  const target = evaluateStaticString(match.targetNode) as ValidatorTarget | undefined;
  if (!target || !TARGETS.has(target)) return undefined;

  const { schema } = extractZodSchemaWithMeta(match.schemaNode, options.zod ?? {});
  const isRef = typeof schema?.$ref === 'string';
  return {
    target,
    schema: {
      name: isRef ? schema.$ref.split('/').pop() : getSchemaName(match.schemaNode),
      jsonSchema: schema,
      zodExpression: match.schemaNode.getText(),
      isAnonymous: true
    },
    hook: match.hookNode
  };
}

interface ValidatorMatch {
  targetNode: Node;
  schemaNode: Node;
  hookNode?: Node;
}

function matchValidatorCall(callExpr: CallExpression, names: Set<string>, depth: number): ValidatorMatch | undefined {
  if (depth > 3) return undefined;
  const args = callExpr.getArguments();
  const callee = callExpr.getExpression();

  if (getCalleeNames(callee).some(n => names.has(n))) {
    if (args.length < 2) return undefined;
    return { targetNode: args[0], schemaNode: args[1], hookNode: args[2] };
  }

  // User-defined wrapper around a validator: map the wrapper's parameters to the call arguments
  const decl = resolveDeclaration(callee);
  if (!decl) return undefined;
  const fn = Node.isVariableDeclaration(decl) ? unwrapExpression(decl.getInitializer() ?? decl) : decl;
  if (!(Node.isArrowFunction(fn) || Node.isFunctionDeclaration(fn) || Node.isFunctionExpression(fn))) return undefined;
  if (fn.getSourceFile().isDeclarationFile() || fn.getSourceFile().isInNodeModules()) return undefined;

  const params = fn.getParameters();
  const substitute = (node: Node): Node => {
    const target = unwrapExpression(node);
    if (Node.isIdentifier(target)) {
      const paramDecl = resolveDeclaration(target);
      const index = params.findIndex(p => p === paramDecl);
      if (index >= 0 && args[index]) return args[index];
    }
    return node;
  };

  for (const inner of fn.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const innerMatch = matchValidatorCall(inner, names, depth + 1);
    if (innerMatch) {
      return {
        targetNode: substitute(innerMatch.targetNode),
        schemaNode: substitute(innerMatch.schemaNode),
        hookNode: innerMatch.hookNode ? substitute(innerMatch.hookNode) : undefined
      };
    }
  }
  return undefined;
}
