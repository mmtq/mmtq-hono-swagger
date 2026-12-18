import { Node } from 'ts-morph';
import type { OpenAPIV3 } from 'openapi-types';
import {
  unwrapExpression,
  resolveDeclaration,
  getValueExpression,
  getImportInfo,
  getCalleeNames,
  evaluateStatic,
  getPropertyName
} from './ast-utils';
import { parseSecurity } from './jsdoc-parser';
import type { SecurityRequirement } from './ir';

/**
 * How a middleware maps to OpenAPI security:
 *   'BearerAuth'                      -> [{ BearerAuth: [] }]
 *   'BearerAuth | CookieAuth'         -> either scheme is accepted
 *   'BearerAuth & ApiKeyAuth'         -> both are required
 *   ['BearerAuth', 'CookieAuth']      -> either scheme is accepted
 *   [{ OAuth2: ['read'] }]            -> raw OpenAPI security requirements
 *   'none'                            -> marks routes behind this middleware as public
 */
export type SecurityMapping = string | string[] | SecurityRequirement[];

export function normalizeSecurityMapping(value: SecurityMapping): SecurityRequirement[] | undefined {
  if (typeof value === 'string') return parseSecurity(value);
  if (Array.isArray(value)) {
    if (value.every(v => typeof v === 'string')) {
      return (value as string[]).map(name => ({ [name]: [] }));
    }
    return value as SecurityRequirement[];
  }
  return undefined;
}

// Declared as `type` aliases (not interfaces) on purpose: type aliases are assignable to the config's
// passthrough schema (which carries an index signature for `x-*` extensions); interfaces are not.
export type HttpSecurityScheme = { type: 'http'; scheme: string; bearerFormat?: string; description?: string };
export type ApiKeySecurityScheme = { type: 'apiKey'; in: 'header' | 'query' | 'cookie'; name: string; description?: string };
export type OAuth2SecurityScheme = { type: 'oauth2'; flows: { [flow: string]: any }; description?: string };
export type OpenIdConnectSecurityScheme = { type: 'openIdConnect'; openIdConnectUrl: string; description?: string };
export type SecurityScheme = HttpSecurityScheme | ApiKeySecurityScheme | OAuth2SecurityScheme | OpenIdConnectSecurityScheme;

/**
 * Ready-made security schemes for common authentication setups.
 *
 * @example
 * securitySchemes: {
 *   BearerAuth: securityPresets.bearer(),
 *   Session: securityPresets.betterAuth(),
 * }
 */
export const securityPresets = {
  /** `Authorization: Bearer <token>` (JWT, opaque tokens, better-auth `bearer()` plugin, ...) */
  bearer(options: { bearerFormat?: string; description?: string } = {}): HttpSecurityScheme {
    return { type: 'http', scheme: 'bearer', ...(options.bearerFormat ? { bearerFormat: options.bearerFormat } : {}), ...(options.description ? { description: options.description } : {}) };
  },
  /** `Authorization: Basic <base64>` */
  basic(options: { description?: string } = {}): HttpSecurityScheme {
    return { type: 'http', scheme: 'basic', ...(options.description ? { description: options.description } : {}) };
  },
  /** API key sent in a header, e.g. `x-api-key` */
  apiKeyHeader(name = 'x-api-key', options: { description?: string } = {}): ApiKeySecurityScheme {
    return { type: 'apiKey', in: 'header', name, ...(options.description ? { description: options.description } : {}) };
  },
  /** API key sent in the query string */
  apiKeyQuery(name = 'api_key', options: { description?: string } = {}): ApiKeySecurityScheme {
    return { type: 'apiKey', in: 'query', name, ...(options.description ? { description: options.description } : {}) };
  },
  /**
   * Session cookie. Note: browsers do not let Swagger UI set the Cookie header itself;
   * sign in through your app on the same origin and the browser sends the cookie automatically.
   */
  cookie(name = 'session', options: { description?: string } = {}): ApiKeySecurityScheme {
    return {
      type: 'apiKey',
      in: 'cookie',
      name,
      description: options.description ?? `Session cookie \`${name}\`. Sign in through the app first; the browser sends the cookie automatically.`
    };
  },
  /**
   * better-auth session cookie (`better-auth.session_token`, or `__Secure-better-auth.session_token`
   * when secure cookies are enabled, which is the default on HTTPS).
   */
  betterAuth(options: { cookiePrefix?: string; secure?: boolean; description?: string } = {}): ApiKeySecurityScheme {
    const name = `${options.secure ? '__Secure-' : ''}${options.cookiePrefix ?? 'better-auth'}.session_token`;
    return {
      type: 'apiKey',
      in: 'cookie',
      name,
      description: options.description ??
        'better-auth session cookie. Sign in (e.g. POST /api/auth/sign-in/email) on the same origin and the browser sends it automatically. ' +
        'For token-based clients enable the better-auth `bearer()` plugin and use a bearer scheme instead.'
    };
  },
  oauth2(flows: OpenAPIV3.OAuth2SecurityScheme['flows'], options: { description?: string } = {}): OAuth2SecurityScheme {
    return { type: 'oauth2', flows, ...(options.description ? { description: options.description } : {}) };
  },
  openIdConnect(openIdConnectUrl: string, options: { description?: string } = {}): OpenIdConnectSecurityScheme {
    return { type: 'openIdConnect', openIdConnectUrl, ...(options.description ? { description: options.description } : {}) };
  }
};

export interface SecurityResolverOptions {
  /** Middleware name -> security mapping (matched against the local name, imported name, or dotted callee text). */
  middleware?: Record<string, SecurityMapping>;
  /** Detect hono/bearer-auth, hono/jwt, hono/jwk and hono/basic-auth automatically. Default: true. */
  autoDetect?: boolean;
  /** Schemes from the config, used to reuse names for auto-detected middleware. */
  schemes?: Record<string, any>;
}

/**
 * Figures out which security requirement a Hono middleware enforces.
 */
export class SecurityResolver {
  readonly detectedSchemes: Record<string, SecurityScheme> = {};
  private readonly mapping = new Map<string, SecurityRequirement[]>();
  private readonly cache = new Map<Node, SecurityRequirement[] | null>();

  constructor(private readonly options: SecurityResolverOptions = {}) {
    for (const [name, value] of Object.entries(options.middleware ?? {})) {
      const normalized = normalizeSecurityMapping(value);
      if (normalized) this.mapping.set(name.replace(/\s+/g, ''), normalized);
    }
  }

  /** Returns the security requirements enforced by a middleware argument, or undefined if it is not an auth middleware. */
  resolve(arg: Node): SecurityRequirement[] | undefined {
    const cached = this.cache.get(arg);
    if (cached !== undefined) return cached ?? undefined;
    const result = this.resolveUncached(arg);
    this.cache.set(arg, result ?? null);
    return result;
  }

  private resolveUncached(arg: Node): SecurityRequirement[] | undefined {
    const node = unwrapExpression(arg);
    const names = new Set<string>();
    let creationCall: Node | undefined;

    if (Node.isCallExpression(node)) {
      getCalleeNames(node.getExpression()).forEach(n => names.add(n));
      creationCall = node;
    } else if (Node.isIdentifier(node) || Node.isPropertyAccessExpression(node)) {
      getCalleeNames(node).forEach(n => names.add(n));
      const value = getValueExpression(resolveDeclaration(node));
      const unwrapped = value ? unwrapExpression(value) : undefined;
      if (unwrapped && Node.isCallExpression(unwrapped)) {
        getCalleeNames(unwrapped.getExpression()).forEach(n => names.add(n));
        creationCall = unwrapped;
      }
    } else {
      return undefined;
    }

    for (const name of names) {
      const mapped = this.mapping.get(name);
      if (mapped) return mapped;
    }

    if (this.options.autoDetect === false || !creationCall || !Node.isCallExpression(creationCall)) return undefined;
    return this.autoDetect(creationCall);
  }

  private autoDetect(call: Node & { getExpression(): Node; getArguments(): Node[] }): SecurityRequirement[] | undefined {
    const callee = unwrapExpression(call.getExpression());
    if (!Node.isIdentifier(callee)) return undefined;
    const info = getImportInfo(callee);
    if (!info) return undefined;
    const key = `${info.module}#${info.importedName}`;
    const options = evaluateStaticLoose(call.getArguments()[0]);

    switch (key) {
      case 'hono/bearer-auth#bearerAuth':
        return [{ [this.ensureScheme(s => s.type === 'http' && /^bearer$/i.test(s.scheme), 'bearerAuth', securityPresets.bearer())]: [] }];
      case 'hono/basic-auth#basicAuth':
        return [{ [this.ensureScheme(s => s.type === 'http' && /^basic$/i.test(s.scheme), 'basicAuth', securityPresets.basic())]: [] }];
      case 'hono/jwt#jwt':
      case 'hono/jwk#jwk': {
        const cookie = options?.cookie;
        const cookieName = typeof cookie === 'string' ? cookie : cookie && typeof cookie === 'object' && typeof (cookie as any).key === 'string' ? (cookie as any).key : undefined;
        if (cookieName) {
          return [{ [this.ensureScheme(s => s.type === 'apiKey' && s.in === 'cookie' && s.name === cookieName, 'cookieAuth', securityPresets.cookie(cookieName))]: [] }];
        }
        return [{ [this.ensureScheme(s => s.type === 'http' && /^bearer$/i.test(s.scheme), 'bearerAuth', securityPresets.bearer({ bearerFormat: 'JWT' }))]: [] }];
      }
      default:
        return undefined;
    }
  }

  /** Reuses a matching scheme from the config, or registers a synthesized one. Returns the scheme name. */
  private ensureScheme(match: (scheme: any) => boolean, preferredName: string, scheme: SecurityScheme): string {
    for (const [name, existing] of Object.entries({ ...(this.options.schemes ?? {}), ...this.detectedSchemes })) {
      if (existing && match(existing)) return name;
    }
    let name = preferredName;
    let counter = 2;
    while (this.options.schemes?.[name] || this.detectedSchemes[name]) name = `${preferredName}${counter++}`;
    this.detectedSchemes[name] = scheme;
    return name;
  }
}

/** Like evaluateStatic for an options object, but tolerant of non-static members (they are skipped). */
function evaluateStaticLoose(node: Node | undefined): Record<string, unknown> | undefined {
  if (!node) return undefined;
  const target = unwrapExpression(node);
  if (!Node.isObjectLiteralExpression(target)) {
    const value = evaluateStatic(target);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  }
  const out: Record<string, unknown> = {};
  for (const prop of target.getProperties()) {
    if (Node.isPropertyAssignment(prop)) {
      const value = evaluateStaticLoose(prop.getInitializer()) ?? evaluateStatic(prop.getInitializer());
      const key = getPropertyName(prop);
      if (key !== undefined) out[key] = value === undefined ? true : value;
    } else if (Node.isShorthandPropertyAssignment(prop)) {
      out[prop.getName()] = evaluateStatic(prop.getNameNode()) ?? true;
    }
  }
  return out;
}
