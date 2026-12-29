import * as path from 'path';
import { Node, ts } from 'ts-morph';
import type { CallExpression, Project, SourceFile } from 'ts-morph';
import type { Diagnostic, IRDeclaredBody, IRFormBody, IRJsonBody, IRResponse, IRRoute, IRSchema, SecurityRequirement, ValidationResult } from '../../core/ir';
import { extractJSDocHints, extractRouterHints } from '../../core/jsdoc-parser';
import type { JSDocHints } from '../../core/jsdoc-parser';
import { SchemaRegistry, extractZodSchemaWithMeta } from '../../core/zod-extractor';
import { SecurityResolver } from '../../core/security';
import type { SecurityMapping } from '../../core/security';
import { analyzeHandlers, collectErrorHandlerResponses } from './handler-analyzer';
import type { HandlerAnalysis, HandlerAnalysisOptions, ThrownError, ErrorHandlerResponse } from './handler-analyzer';
import {
  unwrapExpression,
  resolveDeclaration,
  evaluateStatic,
  evaluateStaticString,
  nodeKey,
  describeLocation
} from '../../core/ast-utils';
import { expandLoops, bindValue, asString } from './loop-bindings';
import type { BoundValue, LoopEnv } from './loop-bindings';

export interface Mount {
  prefix: string;
  appId: string;
  mountedAppId: string;
}

export interface ExtractOptions {
  /** Files to scan. Defaults to every source file of the project. */
  files?: SourceFile[];
  /** Middleware name -> security mapping, e.g. `{ requireAuth: 'BearerAuth' }` */
  securityMiddleware?: Record<string, SecurityMapping>;
  /** Detect hono/bearer-auth, hono/jwt, hono/jwk and hono/basic-auth. Default true. */
  autoDetectAuth?: boolean;
  /** Security schemes from the config (to reuse names for auto-detected middleware). */
  securitySchemes?: Record<string, any>;
  /** Extra function names that behave like `zValidator(target, schema)`. */
  validators?: string[];
  /** Infer response schemas from plain `c.json()` calls. Default true. */
  inferResponses?: boolean;
  /**
   * Entry files of the app. When given, only apps served from these files (and what they mount) are
   * documented; routers that are never mounted are reported instead of being documented at the root.
   */
  entryFiles?: SourceFile[];
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head'];
const OPENAPI_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace']);
/** Methods of a Hono instance that return the same instance (so chains keep the app identity). */
const CHAIN_METHODS = new Set([...HTTP_METHODS, 'all', 'on', 'use', 'route', 'basePath', 'notFound', 'onError', 'mount', 'doc', 'doc31', 'openapi']);
/** `app.fetch`, `app.fire()`, `app.request` – handing these to a server means the app is served. */
const SERVE_MEMBERS = new Set(['fetch', 'fire']);
const REGISTRATION_METHODS = new Set([...HTTP_METHODS, 'all', 'on', 'use', 'route', 'mount', 'onError']);

interface AppRef {
  appId: string;
  prefix: string;
}

interface Order {
  file: string;
  pos: number;
}

interface RawRoute {
  appId: string;
  methods: string[];
  paths: string[];
  call: CallExpression;
  handlers: Node[];
  order: Order;
}

interface MountRecord {
  parent: string;
  prefix: string;
  child: string;
  order: Order;
  call: CallExpression;
}

interface MiddlewareRecord {
  appId: string;
  pattern: string;
  handlers: Node[];
  order: Order;
}

interface ExpandedRoute {
  raw: RawRoute;
  method: string;
  path: string;
  order: Order;
  middlewareSecurity?: SecurityRequirement[];
  /** Tags inherited from the closest router with a `@tags` JSDoc */
  routerTags?: string[];
  /** App whose `onError` handles this route's errors (a router's own handler, else the closest parent's) */
  errorHandlerApp?: string;
}

export function extractRoutes(project: Project, options: ExtractOptions = {}): ValidationResult {
  const extractor = new HonoRouteExtractor(project, options);
  return extractor.run();
}

class HonoRouteExtractor {
  private readonly diagnostics: Diagnostic[] = [];
  private readonly registry = new SchemaRegistry();
  private readonly security: SecurityResolver;
  private readonly appCache = new Map<Node, AppRef | null>();
  /** appId -> node that creates the app (used to read router-level JSDoc) */
  private readonly appOrigins = new Map<string, Node>();
  private readonly routerTagCache = new Map<string, string[] | undefined>();
  private readonly routes: RawRoute[] = [];
  private readonly mounts: MountRecord[] = [];
  private readonly middlewares: MiddlewareRecord[] = [];
  /** appId -> handler passed to `app.onError()` (the last registration wins, as in Hono) */
  private readonly errorHandlers = new Map<string, Node>();
  private readonly errorHandlerCache = new Map<string, ErrorHandlerResponse[]>();
  private readonly result: ValidationResult = { resolved: [], flagged: [], unresolved: [] };

  constructor(private readonly project: Project, private readonly options: ExtractOptions) {
    this.security = new SecurityResolver({
      middleware: options.securityMiddleware,
      autoDetect: options.autoDetectAuth,
      schemes: options.securitySchemes
    });
  }

  run(): ValidationResult {
    const files = (this.options.files ?? this.project.getSourceFiles()).filter(f => !f.isDeclarationFile());
    for (const sourceFile of files) {
      sourceFile.forEachDescendant(node => {
        if (Node.isCallExpression(node)) this.visitCall(node);
      });
    }

    const expanded = this.expandRoots();
    this.result.resolved = this.buildRoutes(expanded);
    this.result.components = this.registry.components;
    this.result.detectedSecuritySchemes = this.security.detectedSchemes;
    this.result.diagnostics = this.diagnostics;
    return this.result;
  }

  // -------------------------------------------------------------------------
  // Collection
  // -------------------------------------------------------------------------

  private visitCall(call: CallExpression): void {
    const callee = unwrapExpression(call.getExpression());
    if (!Node.isPropertyAccessExpression(callee)) return;
    const method = callee.getName();
    if (!REGISTRATION_METHODS.has(method)) return;

    const receiver = callee.getExpression();
    const rawArgs = call.getArguments();
    const loc = describeLocation(call);

    // Routes registered in loops (`for (const m of modules) app.route(m.path, m.router)`) are expanded per element
    const expansion = expandLoops(call, [receiver, ...rawArgs]);
    if (expansion.kind === 'unresolvable') {
      if (this.resolveApp(receiver) || this.isLoopApp(receiver)) {
        this.result.unresolved.push({ method, path: rawArgs[0]?.getText() ?? '', ...loc, reason: expansion.reason });
      }
      return;
    }
    const envs = expansion.kind === 'expanded' ? expansion.envs : [new Map() as LoopEnv];
    for (const env of envs) {
      const boundReceiver = bindValue(receiver, env);
      const app = boundReceiver instanceof Node ? this.resolveApp(boundReceiver) : undefined;
      if (!app) continue;
      this.register(call, callee, method, app, rawArgs.map(a => bindValue(a, env)), loc);
    }
  }

  /** `for (const r of routers) r.get(...)` with an unresolvable source: still worth reporting. */
  private isLoopApp(receiver: Node): boolean {
    try {
      return isHonoType(receiver) === true;
    } catch {
      return false;
    }
  }

  private register(
    call: CallExpression,
    callee: Node & { getNameNode(): Node; getExpression(): Node },
    method: string,
    app: AppRef,
    args: (BoundValue | undefined)[],
    loc: { sourceFile: string; sourceLine: number }
  ): void {
    const order: Order = { file: call.getSourceFile().getFilePath(), pos: callee.getNameNode().getStart() };
    const text = (v: BoundValue | undefined) => (v instanceof Node ? v.getText() : typeof v === 'string' ? v : '<dynamic>');
    const nodes = (vs: (BoundValue | undefined)[]) => vs.filter((v): v is Node => v instanceof Node);

    if (HTTP_METHODS.includes(method)) {
      if (args.length === 0) return;
      let paths = this.staticPathsOf(args[0]);
      let handlers = nodes(args.slice(1));
      if (!paths) {
        // `app.get('/a', h).post(h2)` – Hono reuses the previous path when the path is omitted
        const first = args[0] instanceof Node ? unwrapExpression(args[0]) : undefined;
        if (first && (Node.isArrowFunction(first) || Node.isFunctionExpression(first))) {
          paths = this.previousChainPath(callee.getExpression());
          handlers = nodes(args);
        }
      }
      if (!paths) {
        this.result.unresolved.push({ method, path: text(args[0]), ...loc, reason: 'Dynamic route path (not statically resolvable)' });
        return;
      }
      this.routes.push({ appId: app.appId, methods: [method], paths: paths.map(p => mergePath(app.prefix, p)), call, handlers, order });
      return;
    }

    if (method === 'on') {
      if (args.length < 2) return;
      const methodsValue = args[0] instanceof Node ? evaluateStatic(args[0]) : args[0];
      const methods = (Array.isArray(methodsValue) ? methodsValue : [methodsValue])
        .filter((m): m is string => typeof m === 'string')
        .map(m => m.toLowerCase());
      const paths = this.staticPathsOf(args[1]);
      if (!methods.length || !paths) {
        this.result.unresolved.push({ method: 'on', path: text(args[1]), ...loc, reason: 'Dynamic method or path in app.on()' });
        return;
      }
      const supported = methods.filter(m => OPENAPI_METHODS.has(m));
      const unsupported = methods.filter(m => !OPENAPI_METHODS.has(m));
      if (unsupported.length) {
        this.diagnostics.push({ level: 'info', message: `HTTP method(s) ${unsupported.join(', ').toUpperCase()} cannot be represented in OpenAPI and were skipped`, ...loc });
      }
      if (!supported.length) return;
      this.routes.push({ appId: app.appId, methods: supported, paths: paths.map(p => mergePath(app.prefix, p)), call, handlers: nodes(args.slice(2)), order });
      return;
    }

    if (method === 'all') {
      const paths = args.length ? this.staticPathsOf(args[0]) : undefined;
      this.diagnostics.push({
        level: 'info',
        message: `app.all(${paths ? `'${paths[0]}'` : '...'}) is not documented (it matches every method). Use app.on([...methods], path, ...) to document it.`,
        ...loc
      });
      return;
    }

    if (method === 'use') {
      if (args.length === 0) return;
      const pattern = asString(args[0]);
      const handlers = nodes(pattern !== undefined ? args.slice(1) : args);
      this.middlewares.push({ appId: app.appId, pattern: mergePath(app.prefix, pattern ?? '*'), handlers, order });
      return;
    }

    if (method === 'route') {
      if (args.length < 2) return;
      const prefix = asString(args[0]);
      const child = args[1] instanceof Node ? this.resolveApp(args[1]) : undefined;
      if (prefix === undefined || !child) {
        this.result.unresolved.push({
          method: 'route',
          path: prefix ?? text(args[0]),
          ...loc,
          reason: prefix === undefined ? 'Dynamic sub-router prefix' : 'Dynamic sub-router mounting is not statically traceable'
        });
        return;
      }
      if (child.appId === app.appId) return;
      // A basePath on the mounted router is already part of its route paths
      this.mounts.push({ parent: app.appId, prefix: mergePath(app.prefix, prefix), child: child.appId, order, call });
      return;
    }

    if (method === 'onError') {
      if (args[0] instanceof Node) this.errorHandlers.set(app.appId, args[0]);
      return;
    }

    if (method === 'mount') {
      const prefix = args.length ? asString(args[0]) : undefined;
      this.result.unresolved.push({
        method: 'mount',
        path: prefix ?? (args.length ? text(args[0]) : ''),
        ...loc,
        reason: 'app.mount() attaches a non-Hono application; its routes cannot be documented'
      });
    }
  }

  private staticPathsOf(value: BoundValue | undefined): string[] | undefined {
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) {
      const out = value.map(asString);
      return out.length && out.every((v): v is string => v !== undefined) ? out : undefined;
    }
    return value ? this.staticPaths(value) : undefined;
  }

  private staticPaths(node: Node): string[] | undefined {
    const value = evaluateStatic(node);
    if (typeof value === 'string') return [value];
    if (Array.isArray(value) && value.length && value.every(v => typeof v === 'string')) return value as string[];
    return undefined;
  }

  private previousChainPath(receiver: Node): string[] | undefined {
    const target = unwrapExpression(receiver);
    if (!Node.isCallExpression(target)) return undefined;
    const callee = unwrapExpression(target.getExpression());
    if (!Node.isPropertyAccessExpression(callee)) return undefined;
    const name = callee.getName();
    const args = target.getArguments();
    if (HTTP_METHODS.includes(name) && args.length) {
      return this.staticPaths(args[0]) ?? this.previousChainPath(callee.getExpression());
    }
    if (name === 'on' && args.length > 1) return this.staticPaths(args[1]);
    return undefined;
  }

  // -------------------------------------------------------------------------
  // App identity
  // -------------------------------------------------------------------------

  /**
   * Resolves an expression to the Hono app it refers to. Returns undefined if the expression is not a Hono app,
   * which is what keeps `c.get('user')`, `map.get(key)`, `headers.get(...)` from being treated as routes.
   */
  private resolveApp(raw: Node, depth = 0): AppRef | undefined {
    const node = unwrapExpression(raw);
    if (this.appCache.has(node)) return this.appCache.get(node) ?? undefined;
    if (depth > 30) return undefined;
    this.appCache.set(node, null); // cycle guard
    const result = this.resolveAppUncached(node, depth);
    this.appCache.set(node, result ?? null);
    return result;
  }

  private resolveAppUncached(node: Node, depth: number): AppRef | undefined {
    if (Node.isNewExpression(node)) {
      const verdict = isHonoType(node);
      if (verdict === true || (verdict === undefined && /Hono$/.test(node.getExpression().getText()))) {
        return this.originate(node);
      }
      return undefined;
    }

    if (Node.isCallExpression(node)) {
      const callee = unwrapExpression(node.getExpression());
      if (Node.isPropertyAccessExpression(callee) && CHAIN_METHODS.has(callee.getName())) {
        const base = this.resolveApp(callee.getExpression(), depth + 1);
        if (!base) return undefined;
        if (callee.getName() === 'basePath') {
          const prefix = evaluateStaticString(node.getArguments()[0]);
          if (prefix === undefined) {
            this.diagnostics.push({ level: 'warning', message: 'Dynamic basePath() prefix cannot be resolved; routes are documented without it', ...describeLocation(node) });
            return base;
          }
          return { appId: base.appId, prefix: mergePath(base.prefix, prefix) };
        }
        return base;
      }
      // Factories: createApp(), factory.createApp(), makeRouter() ...
      return isHonoType(node) === true ? this.originate(node) : undefined;
    }

    if (Node.isIdentifier(node) || Node.isPropertyAccessExpression(node)) {
      const decl = resolveDeclaration(node);
      if (!decl) return undefined;

      if (Node.isVariableDeclaration(decl)) {
        const init = decl.getInitializer();
        if (init) {
          const viaInit = this.resolveApp(init, depth + 1);
          if (viaInit) return viaInit;
        }
        const verdict = isHonoType(node);
        if (verdict === true || (verdict === undefined && /\bHono\b/.test(decl.getTypeNode()?.getText() ?? ''))) {
          return this.originate(decl);
        }
        return undefined;
      }
      if (Node.isExportAssignment(decl)) return this.resolveApp(decl.getExpression(), depth + 1);
      if (Node.isPropertyAssignment(decl)) {
        const init = decl.getInitializer();
        return init ? this.resolveApp(init, depth + 1) : undefined;
      }
      if (Node.isParameterDeclaration(decl) || Node.isPropertyDeclaration(decl) || Node.isPropertySignature(decl)) {
        const verdict = isHonoType(node);
        if (verdict === true || (verdict === undefined && /\bHono\b/.test(decl.getTypeNode()?.getText() ?? ''))) {
          if (Node.isPropertyDeclaration(decl) && decl.getInitializer()) {
            const viaInit = this.resolveApp(decl.getInitializer()!, depth + 1);
            if (viaInit) return viaInit;
          }
          return this.originate(decl);
        }
        return undefined;
      }
    }
    return undefined;
  }

  /**
   * Apps served from the entry files: `export default app`, `export default { fetch: app.fetch }`,
   * `serve({ fetch: app.fetch })`, `Deno.serve(app.fetch)`, `handle(app)`, `export const app = ...`.
   */
  private findServedApps(entryFiles: SourceFile[]): Set<string> {
    const served = new Set<string>();
    const add = (node: Node | undefined) => {
      if (!node) return;
      const app = this.resolveApp(node);
      if (app) served.add(app.appId);
    };
    for (const file of entryFiles) {
      file.forEachDescendant(node => {
        if (Node.isExportAssignment(node)) {
          add(node.getExpression());
        } else if (Node.isPropertyAccessExpression(node) && SERVE_MEMBERS.has(node.getName())) {
          add(node.getExpression());
        } else if (Node.isCallExpression(node)) {
          const callee = unwrapExpression(node.getExpression());
          if (Node.isPropertyAccessExpression(callee) && CHAIN_METHODS.has(callee.getName())) return;
          node.getArguments().forEach(add);
        }
      });
      // The entry's own exports (`export const app`, `export { app }`), not re-exports (`export * from './x'`),
      // which make a barrel file look like a server.
      for (const statement of file.getVariableStatements()) {
        if (statement.isExported()) statement.getDeclarations().forEach(d => add(d.getNameNode()));
      }
      for (const decl of file.getExportDeclarations()) {
        if (decl.getModuleSpecifier() || decl.isTypeOnly()) continue;
        for (const spec of decl.getNamedExports()) if (!spec.isTypeOnly()) add(spec.getNameNode());
      }
    }
    return served;
  }

  private describeApp(appId: string): string {
    const origin = this.appOrigins.get(appId);
    if (!origin) return appId;
    const { sourceFile, sourceLine } = describeLocation(origin);
    return `${path.relative(process.cwd(), sourceFile) || sourceFile}:${sourceLine}`;
  }

  private originate(node: Node): AppRef {
    const appId = nodeKey(node);
    if (!this.appOrigins.has(appId)) this.appOrigins.set(appId, node);
    return { appId, prefix: '' };
  }

  private routerTags(appId: string): string[] | undefined {
    if (!this.routerTagCache.has(appId)) {
      const origin = this.appOrigins.get(appId);
      this.routerTagCache.set(appId, origin ? extractRouterHints(origin, this.diagnostics).tags : undefined);
    }
    return this.routerTagCache.get(appId);
  }

  // -------------------------------------------------------------------------
  // Mount resolution
  // -------------------------------------------------------------------------

  private expandRoots(): ExpandedRoute[] {
    const appIds = new Set<string>([
      ...this.routes.map(r => r.appId),
      ...this.mounts.map(m => m.parent),
      ...this.mounts.map(m => m.child)
    ]);
    const mountedChildren = new Set(this.mounts.map(m => m.child));
    const unmounted = [...appIds].filter(id => !mountedChildren.has(id));

    let roots: string[];
    if (this.options.entryFiles) {
      // Entry mode: the apps the entry serves. Re-exported sub-routers are mounted by them, so not roots.
      const served = this.findServedApps(this.options.entryFiles);
      this.result.servedApps = served.size;
      roots = [...served].filter(id => !mountedChildren.has(id));
      if (!roots.length) roots = [...served];
    } else {
      roots = unmounted;
    }

    const reachable = new Set<string>();
    const mark = (id: string) => {
      if (reachable.has(id)) return;
      reachable.add(id);
      this.mounts.filter(m => m.parent === id).forEach(m => mark(m.child));
    };
    roots.forEach(mark);

    if (this.options.entryFiles) {
      const orphans = [...appIds].filter(id => !reachable.has(id));
      if (orphans.length && roots.length) {
        const countOf = (id: string) => this.routes.filter(r => r.appId === id).reduce((n, r) => n + r.methods.length * r.paths.length, 0);
        const dropped = orphans.reduce((n, id) => n + countOf(id), 0);
        this.result.droppedOperations = dropped;
        const named = orphans.map(id => `${this.describeApp(id)} (${countOf(id)})`).join(', ');
        this.diagnostics.push({
          level: 'warning',
          message: `${orphans.length === 1 ? 'A router is' : `${orphans.length} routers are`} never mounted into the app served from the entry, so ${dropped} operation(s) are left out of the spec: ${named}`
        });
      }
    } else {
      // Apps that are only mounted inside a cycle are never reachable from a root: document them standalone.
      for (const id of appIds) {
        if (!reachable.has(id)) {
          roots.push(id);
          mark(id);
        }
      }
      if (roots.length > 1) {
        this.diagnostics.push({
          level: 'info',
          message: `${roots.length} apps/routers are not mounted anywhere and are documented at the root: ${roots.map(id => this.describeApp(id)).join(', ')}. Set \`entry\` in the config to document only what your server serves.`
        });
      }
    }

    const out: ExpandedRoute[] = [];
    for (const root of roots) out.push(...this.expandApp(root, [root]));
    return out;
  }

  private expandApp(appId: string, stack: string[]): ExpandedRoute[] {
    const out: ExpandedRoute[] = [];
    const routerTags = this.routerTags(appId);
    for (const raw of this.routes.filter(r => r.appId === appId)) {
      for (const method of raw.methods) {
        for (const path of raw.paths) out.push({ raw, method, path, order: raw.order, routerTags });
      }
    }
    for (const mount of this.mounts.filter(m => m.parent === appId)) {
      if (stack.includes(mount.child)) {
        this.diagnostics.push({ level: 'warning', message: 'Circular app.route() mounting detected; the cycle was ignored', ...describeLocation(mount.call) });
        continue;
      }
      for (const child of this.expandApp(mount.child, [...stack, mount.child])) {
        // The closest router's tags win; fall back to this router's tags
        out.push({ ...child, path: mergePath(mount.prefix, child.path), order: mount.order, routerTags: child.routerTags ?? routerTags });
      }
    }

    if (this.errorHandlers.has(appId)) {
      for (const route of out) route.errorHandlerApp ??= appId;
    }

    // Apply this app's `use()` middleware (closest registration before the route wins)
    const middlewares = this.middlewares.filter(m => m.appId === appId);
    if (middlewares.length) {
      for (const route of out) {
        if (route.middlewareSecurity) continue;
        for (let i = middlewares.length - 1; i >= 0; i--) {
          const mw = middlewares[i];
          if (!registeredBefore(mw.order, route.order) || !patternMatches(mw.pattern, route.path)) continue;
          const sec = this.middlewareSecurity(mw);
          if (sec) {
            route.middlewareSecurity = sec;
            break;
          }
        }
      }
    }
    return out;
  }

  private handlerOptions(): HandlerAnalysisOptions {
    return {
      zod: { registry: this.registry, diagnostics: this.diagnostics },
      validatorNames: this.options.validators,
      inferResponses: this.options.inferResponses,
      security: this.security
    };
  }

  /**
   * Responses for thrown errors. With an `onError` handler the body is what that handler returns for the status
   * (or for any status, when it passes `err.status` through). Without one, Hono answers an HTTPException with
   * its message as text and any other error with 500, so only HTTPExceptions are documented.
   */
  private handledResponses(errorHandlerApp: string | undefined): ErrorHandlerResponse[] | undefined {
    if (!errorHandlerApp) return undefined;
    let handled = this.errorHandlerCache.get(errorHandlerApp);
    if (!handled) {
      handled = collectErrorHandlerResponses(this.errorHandlers.get(errorHandlerApp)!, this.handlerOptions());
      this.errorHandlerCache.set(errorHandlerApp, handled);
    }
    return handled;
  }

  /** The body the app's `onError` returns for a 401 (what the automatic 401 on protected operations should show). */
  private unauthorizedResponses(errorHandlerApp: string | undefined): IRResponse[] | undefined {
    const handled = this.handledResponses(errorHandlerApp);
    if (!handled) return undefined;
    const exact = handled.filter(h => h.statuses !== 'any' && h.statuses.includes(401));
    const matches = (exact.length ? exact : handled.filter(h => h.statuses === 'any')).filter(h => h.response.schema);
    return matches.length ? matches.map(m => ({ ...m.response, statusCode: 401, description: 'Unauthorized' })) : undefined;
  }

  private errorResponses(thrown: ThrownError[], errorHandlerApp: string | undefined): IRResponse[] {
    const out: IRResponse[] = [];
    const handled = this.handledResponses(errorHandlerApp);
    for (const error of thrown) {
      for (const status of error.statuses) {
        if (!handled) {
          if (!error.httpException) continue;
          out.push({ statusCode: status, description: error.message, schema: { jsonSchema: { type: 'string' }, isAnonymous: true }, contentType: 'text/plain', source: 'inferred' });
          continue;
        }
        const exact = handled.filter(h => h.statuses !== 'any' && h.statuses.includes(status));
        const matches = exact.length ? exact : handled.filter(h => h.statuses === 'any');
        if (!matches.length) {
          out.push({ statusCode: status, description: error.message, source: 'inferred' });
          continue;
        }
        for (const match of matches) out.push({ ...match.response, statusCode: status, description: error.message });
      }
    }
    return out;
  }

  private middlewareSecurity(mw: MiddlewareRecord): SecurityRequirement[] | undefined {
    for (const handler of mw.handlers) {
      const sec = this.security.resolve(handler);
      if (sec) return sec;
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // IR construction
  // -------------------------------------------------------------------------

  private buildRoutes(expanded: ExpandedRoute[]): IRRoute[] {
    const analysisCache = new Map<RawRoute, { analysis: HandlerAnalysis; hints: JSDocHints; declaredBody?: IRDeclaredBody }>();
    const routes: IRRoute[] = [];
    const seen = new Map<string, IRRoute>();

    for (const item of expanded) {
      let cached = analysisCache.get(item.raw);
      if (!cached) {
        const hints = extractJSDocHints(item.raw.call, this.diagnostics);
        // The docs routes of this package (and @hono/swagger-ui) never belong in the document they serve.
        if (isDocsHandler(item.raw.handlers)) hints.ignore = true;
        const analysis = hints.ignore ? { validators: [], responses: [] } : analyzeHandlers(item.raw.handlers, this.handlerOptions());
        if (!hints.ignore && hints.responses?.length) analysis.responses.push(...this.jsdocResponses(item.raw.call, hints));
        const declaredBody = hints.ignore ? undefined : this.jsdocBody(item.raw.call, hints, item.raw.methods);
        cached = { analysis, hints, declaredBody };
        if (!hints.ignore && !declaredBody) this.reportUnknownForm(item.raw.call, analysis);
        analysisCache.set(item.raw, cached);
      }
      const { analysis, hints, declaredBody } = cached;
      if (hints.ignore) continue;

      for (const variant of toOpenApiPaths(item.path)) {
        const loc = describeLocation(item.raw.call);
        const route: IRRoute = {
          appId: item.raw.appId,
          method: item.method,
          path: variant.path,
          pathParams: variant.params,
          pathParamPatterns: Object.keys(variant.patterns).length ? variant.patterns : undefined,
          responses: [...analysis.responses, ...this.errorResponses(analysis.thrown ?? [], item.errorHandlerApp)].map(r => ({ ...r })),
          sourceFile: loc.sourceFile,
          sourceLine: loc.sourceLine,
          operationId: hints.operationId,
          summary: hints.summary,
          description: hints.description,
          tags: hints.tags ?? item.routerTags,
          deprecated: hints.deprecated,
          security: hints.security ?? analysis.security ?? item.middlewareSecurity,
          openapiOverride: hints.override,
          unauthorized: this.unauthorizedResponses(item.errorHandlerApp),
          validationHandled: analysis.validationHandled,
          inferredParameters: analysis.inputs?.flatMap(i => i.parameters),
          inferredForm: hasBody(item.method) ? this.mergeForms(analysis.inputs) : undefined,
          inferredJson: hasBody(item.method) ? this.mergeJson(analysis.inputs) : undefined,
          declaredBody: hasBody(item.method) ? declaredBody : undefined
        };
        for (const validator of analysis.validators) {
          switch (validator.target) {
            case 'json':
            case 'form':
              route.requestBody = bothSchemas(route.requestBodyType === validator.target ? route.requestBody : undefined, validator.schema);
              route.requestBodyType = validator.target;
              break;
            case 'query':
              route.querySchema = bothSchemas(route.querySchema, validator.schema);
              break;
            case 'header':
              route.headerSchema = bothSchemas(route.headerSchema, validator.schema);
              break;
            case 'param':
              route.paramSchema = bothSchemas(route.paramSchema, validator.schema);
              break;
            case 'cookie':
              route.cookieSchema = bothSchemas(route.cookieSchema, validator.schema);
              break;
          }
        }

        const key = `${route.method} ${route.path}`;
        const existing = seen.get(key);
        if (existing) {
          // Hono runs the first registered handler; keep it and report the duplicate.
          if (existing.sourceFile !== route.sourceFile || existing.sourceLine !== route.sourceLine) {
            this.result.flagged.push({
              route,
              reason: `Duplicate route ${route.method.toUpperCase()} ${route.path} (first defined at ${existing.sourceFile}:${existing.sourceLine}); only the first is documented`
            });
          }
          continue;
        }
        seen.set(key, route);
        routes.push(route);
      }
    }
    return routes;
  }

  private mergeForms(inputs: HandlerAnalysis['inputs']): IRFormBody | undefined {
    // Next to `c.req.json()` the form is only one of the bodies the route accepts
    const forms = (inputs ?? []).flatMap(i => (i.readsJson ? [] : i.form ?? []));
    if (!forms.length) return undefined;
    return { schemas: forms.flatMap(f => f.schemas), alternatives: forms.flatMap(f => f.alternatives ?? []), fields: forms.flatMap(f => f.fields) };
  }

  private mergeJson(inputs: HandlerAnalysis['inputs']): IRJsonBody | undefined {
    // Next to a form, JSON is only one of the bodies the route accepts
    if (inputs?.some(i => i.form)) return undefined;
    const bodies = (inputs ?? []).flatMap(i => i.json ?? []);
    if (!bodies.length) return undefined;
    return {
      schemas: bodies.flatMap(b => b.schemas),
      alternatives: bodies.flatMap(b => b.alternatives ?? []),
      required: bodies.some(b => b.required)
    };
  }

  private reportUnknownForm(call: CallExpression, analysis: HandlerAnalysis): void {
    if (analysis.validators.some(v => v.target === 'form' || v.target === 'json')) return;
    if (analysis.inputs?.some(i => i.form && i.readsJson)) {
      this.diagnostics.push({
        level: 'info',
        message: 'This route reads a JSON body and a form, so its request body is not documented: add "@body <content type> {Schema}"',
        ...describeLocation(call)
      });
      return;
    }
    const form = this.mergeForms(analysis.inputs);
    if (!form || form.schemas.length || form.alternatives?.length || form.fields.length) return;
    this.diagnostics.push({
      level: 'info',
      message: 'This route reads a form whose fields could not be determined: add "@body multipart/form-data {Schema}" and "@formFile <name>"',
      ...describeLocation(call)
    });
  }

  /** The request body stated with `@body` and `@formFile`. */
  private jsdocBody(call: CallExpression, hints: JSDocHints, methods: string[]): IRDeclaredBody | undefined {
    if (!hints.body && !hints.files) return undefined;
    if (!methods.some(hasBody)) {
      this.diagnostics.push({ level: 'info', message: '@body and @formFile were ignored: a GET or HEAD route has no request body', ...describeLocation(call) });
      return undefined;
    }
    const files = (hints.files ?? []).map(f => ({
      name: f.name,
      required: f.required,
      schema: { type: 'string', format: 'binary', ...(f.description ? { description: f.description } : {}) }
    }));
    let schema: any;
    if (hints.body?.schemaName) {
      const nameNode = this.findInScope(call, hints.body.schemaName);
      if (!nameNode) {
        this.diagnostics.push({ level: 'warning', message: `@body schema "${hints.body.schemaName}" was not found in scope`, ...describeLocation(call) });
        if (!hints.body.contentType && !files.length) return undefined;
      } else {
        schema = extractZodSchemaWithMeta(nameNode, { registry: this.registry, diagnostics: this.diagnostics }).schema;
      }
    }
    const contentType = hints.body?.contentType ?? (files.length ? undefined : 'application/json');
    return { contentType, schema, description: hints.body?.description, files };
  }

  private jsdocResponses(call: CallExpression, hints: JSDocHints): IRResponse[] {
    const out: IRResponse[] = [];
    for (const hint of hints.responses ?? []) {
      const response: IRResponse = { statusCode: hint.status, description: hint.description, source: 'jsdoc' };
      if (hint.schemaName) {
        const nameNode = this.findInScope(call, hint.schemaName);
        if (!nameNode) {
          this.diagnostics.push({ level: 'warning', message: `@response schema "${hint.schemaName}" was not found in scope`, ...describeLocation(call) });
        } else {
          const { schema } = extractZodSchemaWithMeta(nameNode, { registry: this.registry, diagnostics: this.diagnostics });
          response.schema = { name: hint.schemaName, jsonSchema: schema, isAnonymous: true };
          response.contentType = 'application/json';
        }
      }
      out.push(response);
    }
    return out;
  }

  private findInScope(node: Node, name: string): Node | undefined {
    try {
      const symbols = this.project.getTypeChecker().getSymbolsInScope(node, ts.SymbolFlags.Value | ts.SymbolFlags.Alias);
      const symbol = symbols.find(s => s.getName() === name);
      const decl = symbol?.getDeclarations()[0];
      if (!decl) return undefined;
      if (Node.isVariableDeclaration(decl)) return decl.getNameNode();
      if (Node.isImportSpecifier(decl)) return decl.getAliasNode() ?? decl.getNameNode();
      if (Node.isImportClause(decl)) return decl.getDefaultImport();
      return undefined;
    } catch {
      return undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * true  -> structurally a Hono instance
 * false -> resolvable type that is not a Hono instance (Map, Context, Headers, ...)
 * undefined -> type could not be resolved (e.g. hono types not installed): caller decides by syntax
 */
function isHonoType(node: Node): boolean | undefined {
  try {
    const type = node.getType().getNonNullableType();
    if (type.isAny() || type.isUnknown()) return undefined;
    const has = (name: string) => !!type.getProperty(name);
    return has('route') && has('basePath') && has('fetch') && has('get') && has('use');
  } catch {
    return undefined;
  }
}

function hasBody(method: string): boolean {
  return !/^(get|head)$/i.test(method);
}

/** Two validators for the same target both apply: the request has to satisfy the two schemas. */
function bothSchemas(first: IRSchema | undefined, second: IRSchema): IRSchema {
  return first ? { jsonSchema: { allOf: [first.jsonSchema, second.jsonSchema] }, isAnonymous: true } : second;
}

function registeredBefore(a: Order, b: Order): boolean {
  // Across files the registration order is unknown; assume the middleware applies.
  return a.file !== b.file || a.pos < b.pos;
}

/** Hono's mergePath: joins a prefix and a sub-path the way app.route()/basePath() do. */
export function mergePath(base: string, sub: string): string {
  if (!base || base === '/') {
    if (!sub) return '/';
    return sub.startsWith('/') || sub === '*' ? sub : `/${sub}`;
  }
  const normalizedBase = base.startsWith('/') ? base : `/${base}`;
  if (!sub || sub === '/') return normalizedBase;
  const trimmedBase = normalizedBase.endsWith('/') ? normalizedBase.slice(0, -1) : normalizedBase;
  const trimmedSub = sub.startsWith('/') ? sub.slice(1) : sub;
  return `${trimmedBase}/${trimmedSub}`;
}

/** Does a `use()` pattern (Hono syntax) apply to a route path (Hono syntax)? */
export function patternMatches(pattern: string, path: string): boolean {
  if (pattern === '*' || pattern === '/*') return true;
  const parts = pattern.split('/').map(segment => {
    if (segment === '*') return '[^]*';
    if (segment.startsWith(':')) return '[^/]+';
    return segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^]*');
  });
  let source = parts.join('/');
  // `/api/*` also matches `/api`
  if (source.endsWith('/[^]*')) source = `${source.slice(0, -'/[^]*'.length)}(?:/[^]*)?`;
  try {
    return new RegExp(`^${source}$`).test(path);
  } catch {
    return false;
  }
}

export interface OpenApiPathVariant {
  path: string;
  params: string[];
  patterns: Record<string, string>;
}

/**
 * Converts a Hono path to OpenAPI path(s):
 *   /users/:id            -> /users/{id}
 *   /posts/:id{[0-9]+}    -> /posts/{id}            (pattern: [0-9]+)
 *   /api/animal/:type?    -> /api/animal and /api/animal/{type}   (OpenAPI has no optional path params)
 */
export function toOpenApiPaths(honoPath: string): OpenApiPathVariant[] {
  const segments = honoPath.split('/');
  let variants: OpenApiPathVariant[] = [{ path: '', params: [], patterns: {} }];

  segments.forEach((segment, index) => {
    if (index === 0 && segment === '') return;
    const match = segment.match(/^:([^{}?]+)(?:\{(.+)\})?(\?)?$/);
    if (!match) {
      variants = variants.map(v => ({ ...v, path: `${v.path}/${segment}` }));
      return;
    }
    const [, name, pattern, optional] = match;
    const withParam = variants.map(v => ({
      path: `${v.path}/{${name}}`,
      params: [...v.params, name],
      patterns: pattern ? { ...v.patterns, [name]: pattern } : v.patterns
    }));
    variants = optional ? [...variants, ...withParam] : withParam;
  });

  return variants.map(v => ({ ...v, path: v.path === '' ? '/' : v.path }));
}

const DOCS_HANDLERS = new Set(['apiDocs', 'swaggerUI']);

/** `app.get('/docs', swaggerUI(...))` / `app.get('/docs/openapi.json', apiDocs(...))`: no `@openapi-ignore` needed. */
function isDocsHandler(handlers: readonly Node[]): boolean {
  return handlers.some((handler) => {
    const node = unwrapExpression(handler);
    if (!Node.isCallExpression(node)) return false;
    const callee = unwrapExpression(node.getExpression());
    return Node.isIdentifier(callee) && DOCS_HANDLERS.has(callee.getText());
  });
}
