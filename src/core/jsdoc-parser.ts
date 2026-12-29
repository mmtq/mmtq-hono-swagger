import { Node } from 'ts-morph';
import { unwrapExpression, describeLocation } from './ast-utils';
import type { Diagnostic, SecurityRequirement } from './ir';

export interface JSDocResponseHint {
  status: string;
  /** Name of a schema in scope, written as `{SchemaName}` */
  schemaName?: string;
  description?: string;
}

export interface JSDocBodyHint {
  contentType?: string;
  /** Name of a schema in scope, written as `{SchemaName}` */
  schemaName?: string;
  description?: string;
}

export interface JSDocFileHint {
  name: string;
  required: boolean;
  description?: string;
}

export interface JSDocHints {
  summary?: string;
  description?: string;
  tags?: string[];
  /** `[]` means explicitly public (`@public`, `@security none`). */
  security?: SecurityRequirement[];
  deprecated?: boolean;
  ignore?: boolean;
  override?: any;
  operationId?: string;
  responses?: JSDocResponseHint[];
  body?: JSDocBodyHint;
  files?: JSDocFileHint[];
}

/**
 * Extracts documentation hints from the JSDoc comment attached to a route registration.
 *
 * Supported placements:
 *   /** doc *\/ app.get('/a', ...)
 *   /** doc *\/ export const routes = new Hono().get('/a', ...)   (applies to the first route of the chain)
 *   app.get('/a', ...)
 *     /** doc *\/
 *     .post('/b', ...)                                             (applies to the chained route)
 */
export function extractJSDocHints(callExpr: Node, diagnostics?: Diagnostic[]): JSDocHints {
  const comment = findDocComment(callExpr);
  if (!comment) return {};
  return parseHints(comment, callExpr, diagnostics);
}

function findDocComment(callExpr: Node): string | undefined {
  if (!Node.isCallExpression(callExpr)) return undefined;
  const callee = callExpr.getExpression();

  if (Node.isPropertyAccessExpression(callee)) {
    const receiver = callee.getExpression();
    // Comment placed between the receiver and `.method(`
    const between = callExpr.getSourceFile().getFullText().slice(receiver.getEnd(), callee.getNameNode().getStart());
    const inline = lastJsDoc(between);
    if (inline) return inline;
    // In a chain, the statement's JSDoc belongs to the first route only
    if (Node.isCallExpression(unwrapExpression(receiver))) return undefined;
  }

  return findStatementDoc(callExpr);
}

/** Walks up to the enclosing statement, but only through nodes for which `node` is the "head" of the expression. */
function findStatementDoc(node: Node): string | undefined {
  let current: Node = node;
  for (let i = 0; i < 50; i++) {
    const parent = current.getParent();
    if (!parent) return undefined;
    if (Node.isExpressionStatement(parent) || Node.isVariableStatement(parent) || Node.isExportAssignment(parent)) {
      return lastLeadingJsDoc(parent);
    }
    const passThrough =
      (Node.isPropertyAccessExpression(parent) && parent.getExpression() === current) ||
      (Node.isCallExpression(parent) && parent.getExpression() === current) ||
      Node.isParenthesizedExpression(parent) ||
      Node.isAsExpression(parent) ||
      Node.isSatisfiesExpression(parent) ||
      Node.isNonNullExpression(parent) ||
      Node.isAwaitExpression(parent) ||
      (Node.isVariableDeclaration(parent) && parent.getInitializer() === current) ||
      Node.isVariableDeclarationList(parent);
    if (!passThrough) return undefined;
    current = parent;
  }
  return undefined;
}

export interface RouterHints {
  tags?: string[];
}

/**
 * Router-level hints, read from the JSDoc of the statement that creates a Hono app:
 *
 *   /** @tags Products *\/
 *   const products = new Hono();
 *
 * The tags apply to every route of that router (and of routers mounted into it) that has no `@tags` of its own.
 */
export function extractRouterHints(creationNode: Node, diagnostics?: Diagnostic[]): RouterHints {
  const comment = findStatementDoc(creationNode);
  if (!comment) return {};
  const hints = parseHints(comment, creationNode, diagnostics);
  return hints.tags?.length ? { tags: hints.tags } : {};
}

function lastLeadingJsDoc(statement: Node): string | undefined {
  const ranges = statement.getLeadingCommentRanges();
  for (let i = ranges.length - 1; i >= 0; i--) {
    const text = ranges[i].getText();
    if (text.startsWith('/**')) return text;
  }
  return undefined;
}

function lastJsDoc(text: string): string | undefined {
  const matches = text.match(/\/\*\*[\s\S]*?\*\//g);
  return matches ? matches[matches.length - 1] : undefined;
}

interface RawTag {
  name: string;
  text: string;
}

export function parseDocComment(raw: string): { description: string; tags: RawTag[] } {
  const body = raw.replace(/^\/\*\*/, '').replace(/\*\/$/, '');
  const lines = body.split(/\r?\n/).map(line => line.replace(/^\s*\*?\s?/, ''));
  const descriptionLines: string[] = [];
  const tags: RawTag[] = [];
  let current: RawTag | undefined;

  for (const line of lines) {
    const tagMatch = line.match(/^\s*@([\w-]+)\s*(.*)$/);
    if (tagMatch) {
      current = { name: tagMatch[1], text: tagMatch[2] };
      tags.push(current);
    } else if (current) {
      current.text += `\n${line}`;
    } else {
      descriptionLines.push(line);
    }
  }
  for (const tag of tags) tag.text = tag.text.trim();
  return { description: descriptionLines.join('\n').trim(), tags };
}

function parseHints(comment: string, node: Node, diagnostics?: Diagnostic[]): JSDocHints {
  const hints: JSDocHints = {};
  const warn = (message: string) => diagnostics?.push({ level: 'warning', message, ...describeLocation(node) });
  const { description, tags } = parseDocComment(comment);

  let explicitDescription: string | undefined;

  for (const tag of tags) {
    const text = tag.text;
    switch (tag.name.toLowerCase()) {
      case 'summary':
        hints.summary = text;
        break;
      case 'description':
        explicitDescription = text;
        break;
      case 'tags':
      case 'tag': {
        const list = text.split(',').map(t => t.trim()).filter(Boolean);
        hints.tags = [...new Set([...(hints.tags ?? []), ...list])];
        break;
      }
      case 'security': {
        const parsed = parseSecurity(text);
        if (parsed === undefined) {
          warn(`Invalid @security value "${text}". Use a scheme name (@security BearerAuth), JSON ({"BearerAuth": []}) or "none".`);
        } else if (parsed.length === 0) {
          hints.security = [];
        } else {
          hints.security = [...(hints.security ?? []), ...parsed];
        }
        break;
      }
      case 'public':
      case 'noauth':
      case 'no-auth':
        hints.security = [];
        break;
      case 'deprecated':
        hints.deprecated = true;
        break;
      case 'openapi-ignore':
      case 'hidden':
      case 'ignore':
        hints.ignore = true;
        break;
      case 'openapi-override':
        try {
          const value = JSON.parse(text);
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('must be a JSON object');
          hints.override = deepMerge(hints.override ?? {}, value);
        } catch (e: any) {
          warn(`Invalid JSON in @openapi-override: ${e?.message ?? e}`);
        }
        break;
      case 'operationid':
        if (text) hints.operationId = text.split(/\s+/)[0];
        break;
      case 'response':
      case 'responses': {
        const match = text.match(/^(\d{3}|[1-5]XX|default)\b\s*(?:\{([\w$.]+)\})?\s*(?:-\s*)?([\s\S]*)$/i);
        if (!match) {
          warn(`Invalid @response "${text}". Expected "@response <status> [{SchemaName}] [description]".`);
          break;
        }
        hints.responses = [...(hints.responses ?? []), {
          status: match[1].toUpperCase(),
          schemaName: match[2] || undefined,
          description: match[3]?.trim() || undefined
        }];
        break;
      }
      case 'body': {
        const match = text.match(/^([\w.+-]+\/[\w.+*-]+)?\s*(?:\{([\w$.]+)\})?\s*(?:-\s*)?([\s\S]*)$/);
        if (!match || (!match[1] && !match[2])) {
          warn(`Invalid @body "${text}". Expected "@body [content type] [{SchemaName}] [description]".`);
          break;
        }
        hints.body = { contentType: match[1]?.toLowerCase(), schemaName: match[2] || undefined, description: match[3].trim() || undefined };
        break;
      }
      case 'formfile': {
        // `@formFile name description`, or `@formFile [name]` for an optional file
        const match = text.match(/^(\[)?([\w$.-]+)\]?(?:\s+(?:-\s*)?([\s\S]+))?$/);
        if (!match) {
          warn(`Invalid @formFile "${text}". Expected "@formFile <field name> [description]".`);
          break;
        }
        hints.files = [...(hints.files ?? []), { name: match[2], required: !match[1], description: match[3]?.trim() || undefined }];
        break;
      }
      default:
        break;
    }
  }

  if (explicitDescription !== undefined) {
    hints.description = explicitDescription || undefined;
    if (!hints.summary && description) hints.summary = description.split('\n')[0].trim();
  } else if (description) {
    if (hints.summary) {
      hints.description = description;
    } else {
      // Conventional JSDoc: first line is the summary, the rest is the description
      const [first, ...rest] = description.split('\n');
      hints.summary = first.trim();
      const remaining = rest.join('\n').trim();
      if (remaining) hints.description = remaining;
    }
  }

  return hints;
}

/**
 * Parses the value of a @security tag.
 *   none | public | []                    -> []   (no auth)
 *   BearerAuth                            -> [{ BearerAuth: [] }]
 *   BearerAuth | CookieAuth               -> [{ BearerAuth: [] }, { CookieAuth: [] }]   (either one)
 *   BearerAuth & ApiKey                   -> [{ BearerAuth: [], ApiKey: [] }]           (both)
 *   OAuth2 read:users write:users         -> [{ OAuth2: ['read:users', 'write:users'] }]
 *   {"BearerAuth": []}  /  [{"BearerAuth": []}]   (raw OpenAPI)
 */
export function parseSecurity(text: string): SecurityRequirement[] | undefined {
  const value = text.trim();
  if (!value) return undefined;
  if (/^(none|public|\[\s*\])$/i.test(value)) return [];

  if (value.startsWith('{') || value.startsWith('[')) {
    try {
      const parsed = JSON.parse(value);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      if (list.every(isSecurityRequirement)) return list;
    } catch {
      // fall through
    }
    return undefined;
  }

  const alternatives = value.split(/\s*[|,]\s*/).filter(Boolean);
  const out: SecurityRequirement[] = [];
  for (const alternative of alternatives) {
    const requirement: SecurityRequirement = {};
    for (const part of alternative.split(/\s*[&+]\s*/).filter(Boolean)) {
      const [name, ...scopes] = part.split(/\s+/);
      if (!/^[A-Za-z0-9._-]+$/.test(name)) return undefined;
      requirement[name] = scopes;
    }
    if (Object.keys(requirement).length) out.push(requirement);
  }
  return out.length ? out : undefined;
}

function isSecurityRequirement(value: unknown): value is SecurityRequirement {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.values(value as object).every(v => Array.isArray(v) && v.every(s => typeof s === 'string'));
}

export function deepMerge(target: any, source: any): any {
  if (!isPlainObject(target) || !isPlainObject(source)) return source;
  // A schema reference cannot be merged with other keywords: replace it
  if ('$ref' in target || '$ref' in source) return source;
  const out: any = { ...target };
  for (const [key, value] of Object.entries(source)) {
    out[key] = key in out ? deepMerge(out[key], value) : value;
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
