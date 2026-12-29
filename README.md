# hono-swagger

> Unofficial, community project. Not affiliated with or endorsed by Hono.

A zero-runtime-overhead, statically analyzed OpenAPI 3 generator for Hono and Zod.

Stop manually maintaining duplicate OpenAPI metadata! `hono-swagger` is a CLI tool that parses your TypeScript AST at build-time to automatically generate a complete OpenAPI 3.x specification and Swagger UI from your existing Hono routes and Zod schemas.

## Features

- **Zero Runtime Overhead**: The documentation generation happens entirely at build-time. Your production Hono application isn't bloated with reflection or metadata-generation logic.
- **Single Source of Truth**: Your actual Hono routes, Zod schemas, and JSDoc comments are the only source of truth. No need to wrap your routes in `describeRoute()` objects.
- **Type-Safe Responses**: The lightweight `typed()` helper guarantees that your route handlers actually return the data shape declared in your Zod schemas.
- **Built-in Swagger UI**: Effortlessly serve the beautiful Swagger UI directly from your Hono app using our zero-dependency middleware.

## Installation

```bash
npm install hono-swagger
```

*(Works with Hono 4 and 5, and Zod 3 and 4. The `typed()` helper has no dependency on a specific Zod version.)*

## Quick Start

### 1. Configure the Generator

Create an `openapi.config.ts` file in the root of your project:

```typescript
export default {
  info: {
    title: 'My Hono API',
    version: '1.0.0',
    description: 'Documentation generated at build-time!'
  },
  servers: [
    { url: 'http://localhost:3000', description: 'Local Server' }
  ],
  entry: 'src/index.ts', // The file that serves your app (optional: detected by convention)
  outputDir: 'docs', // Where the generated openapi.json and static UI will be saved
  formats: ['json'],
  swaggerUi: true // Set to false to disable generating static Swagger UI HTML
};
```

**How files are found.** Like your runtime, the generator starts at the entry file and follows its imports. Only code your server actually loads is scanned, and only the app it serves is documented. Without `entry` it uses the first of: a `.ts` `module`/`main` in package.json, `src/{index,app,server,main}.ts`, the same names in the project root. A router that is imported but never mounted is reported instead of documented. If the detected file serves no app (e.g. `src/index.ts` is only a barrel), all of `src/` is scanned and a warning tells you to set `entry`.

The entry file can serve the app in any of these ways: `export default app`, `export default { fetch: app.fetch }` (Bun, Workers), `serve({ fetch: app.fetch })` (Node), `Deno.serve(app.fetch)`, `handle(app)` (Lambda, Vercel), `export const app = ...`.

For file-based routing (e.g. HonoX), where nothing imports the route files, set `include: ['app/routes/**/*.ts']` instead.

*(Note: The CLI natively loads `.ts` configuration files out of the box using `jiti`, no need to compile it to JS or run via `tsx`!)*

### 2. Write Your Routes

Write your Hono routes like normal, using `@hono/zod-validator`.

To strongly type your API responses, wrap your JSON responses in the `typed()` helper from `hono-swagger/helpers`. You can also use standard JSDoc comments to enrich your documentation!

```typescript
import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { typed } from 'hono-swagger/helpers';

const app = new Hono();

export const UserSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  age: z.number().int().min(0)
});

/**
 * @summary Get a user by ID
 * @description Fetches a user securely from the database.
 * @tags Users
 */
app.get('/users/:id', zValidator('param', z.object({ id: z.string() })), (c) => {
  const { id } = c.req.valid('param');
  
  // typed() ensures your response matches UserSchema!
  return typed(c, UserSchema, { id, name: 'Alice', age: 30 }); 
});
```

Plain `c.json(data, status)` responses are documented too: their body schema is inferred from the TypeScript type of `data`. Use `typed()` when you want a named, reusable schema (`$ref`) and compile-time checking against it.

#### What is detected automatically
- `app.get/post/put/patch/delete/options/head`, `app.on([...methods], path | paths)`, chained routes (`new Hono().get(...).post(...)`), `basePath()`, and `app.route()` mounts at any depth (circular mounts are reported, not followed)
- Any folder layout (`src/modules/<name>/{routes,controller,service,schema}.ts`, barrel `index.ts` files, default or named exports): routers, handlers and schemas are followed through imports, so nothing has to be listed in the config
- Modules registered in loops over a constant list: `for (const m of modules) app.route(m.path, m.router)`, `modules.forEach(({ path, router }) => ...)`, `Object.entries(routers)`. A loop over a value only known at runtime (e.g. read from the file system) is reported as unresolved instead of guessed
- Hono path syntax: `/:id`, `/:id{[0-9]+}` (becomes a `pattern`), optional `/:id?` (documented as two paths)
- Handlers defined inline, as named functions, imported controllers, `factory.createHandlers(...)` and `createMiddleware(...)`
- `zValidator` targets `json`, `form` (multipart / urlencoded, `z.instanceof(File)` becomes binary), `query`, `param`, `header` and `cookie`, including aliased imports, validators stored in variables, and your own wrapper functions (list extra names in `validators` if they are not found automatically)
- Inputs read from the context and checked with Zod, `schema.parse(c.req.query('page'))`, and form uploads, in the handler or in helpers that receive `c` (see [Requests without a validator](#requests-without-a-validator))
- Responses from `typed()`, `c.json`, `c.text`, `c.html`, `c.body`, `c.redirect`, `c.notFound`, `new Response(...)` and `throw new HTTPException(status)`
- Schemas imported from other files, re-exports, tsconfig path aliases (`@/schemas`), schema factories such as `paginated(UserSchema)`, functions that return fields (`z.object({ ...listQueryFields(['date']) })`), fields added under a condition (`...(admin ? { role } : {})`, optional when the condition is not known at build time), recursive `z.lazy` schemas, and both Zod 3 and Zod 4 APIs

Anything that cannot be resolved statically (for example a computed path) is reported by `generate` and `validate` instead of being guessed.

#### Supported JSDoc Tags
- First line of the comment: summary. The remaining lines: description.
- `@summary <text>` / `@description <text>`
- `@tags <comma, separated, tags>` (or one `@tag` per tag)
- `@operationId <id>` (otherwise generated from the method and path, always unique)
- `@security <scheme>`: see [Authentication](#5-authentication)
- `@public`: no authentication, overriding global or middleware security
- `@response <status> [{SchemaName}] [description]`, e.g. `@response 404 {ErrorSchema} User not found`
- `@body [content type] [{SchemaName}] [description]`: the request body, `application/json` unless you say otherwise. Replaces what was detected
- `@formFile <field name> [description]`: a file in a `multipart/form-data` body; `@formFile [name]` for an optional one. Can be repeated, with or without `@body`. Both are ignored on `GET` and `HEAD` routes
- `@deprecated`
- `@openapi-ignore`: hides the route from the generated documentation
- `@openapi-override <json>`: deep-merged into the generated operation

Chained routes can carry their own JSDoc: place the comment directly before `.post(...)`.

**Router-level tags.** Put `@tags` on the statement that creates a router, and every route on it (and on routers mounted into it) inherits the tag:

```typescript
/** @tags Products */
const products = new Hono();

products.get('/', listProducts);        // tags: Products
/** @tags Admin */
products.delete('/:id', deleteProduct); // tags: Admin (a route's own @tags replaces the router's)
```

With nested routers, the closest router with `@tags` wins.

### 3. Serve the Swagger UI

You can serve the generated docs directly from your Hono application with the included helpers (no extra dependencies):

```typescript
import { apiDocs, swaggerUI } from 'hono-swagger/helpers';

// 1. The OpenAPI document (the generator leaves apiDocs() / swaggerUI() routes out of the spec by itself)
app.get('/docs/openapi.json', apiDocs({ file: './docs/openapi.json' }));

// 2. The Swagger UI page
app.get('/docs', swaggerUI({ url: '/docs/openapi.json' }));
```

On Cloudflare Workers and other runtimes without a file system, pass the document instead: `apiDocs({ spec: openapi })` (`import openapi from './docs/openapi.json'`).

#### Keeping the docs out of production

Like Spring Boot's `springdoc.swagger-ui.enabled` and `springdoc.api-docs.enabled`, there are two switches: one for the page, one for the OpenAPI document (which is the full list of your routes, so hide both).

```typescript
app.get('/docs/openapi.json', apiDocs({ file: './docs/openapi.json', enabled: false }));
app.get('/docs', swaggerUI({ url: '/docs/openapi.json', enabled: false }));
```

- **`enabled` is optional and defaults to off when `NODE_ENV=production`**, on otherwise. An explicit `true` or `false` always wins, so a public API can opt in (`enabled: true`) and a staging server can opt in with its own flag, for example `enabled: process.env.EXPOSE_DOCS === 'true'`.
- A disabled route answers exactly like a route that does not exist: `404`, and your `app.notFound` handler runs. The file is never read. One `[hono-swagger] ... is disabled because NODE_ENV=production` line per route is logged at startup when the default switched it off (so two lines when both are off).
- The decision is made at runtime, when the server starts, so the same build output is safe to deploy anywhere.

**At build time** the config has matching switches for what `generate` writes (both default to `true`, because `NODE_ENV` is often not set during a build):

```typescript
export default defineConfig({
  swaggerUi: { enabled: false },   // or `swaggerUi: false`: no index.html
  apiDocs: { enabled: false },     // no openapi.json / swagger.yaml (and no page: it would have nothing to show)
});
```

Use these to keep the files out of a production image entirely. Then do not import or serve them (`apiDocs({ file })` would answer 404 anyway). Files left over from an earlier run are not removed; run `hono-swagger clean` first.

### 4. Generate the Docs!

Run the CLI tool to statically analyze your code and generate the `docs/openapi.json` file:

```bash
npx hono-swagger generate
```

Now start your Hono app, navigate to `/docs`, and enjoy your fully typed OpenAPI documentation!

### 5. Authentication

Define your security schemes in the config. `securityPresets` covers the common cases:

```typescript
import { defineConfig, securityPresets } from 'hono-swagger';

export default defineConfig({
  info: { title: 'My API', version: '1.0.0' },
  securitySchemes: {
    Bearer: securityPresets.bearer({ bearerFormat: 'JWT' }),   // Authorization: Bearer <token>
    Session: securityPresets.betterAuth(),                      // better-auth.session_token cookie
    ApiKey: securityPresets.apiKeyHeader('x-api-key'),
    // also: securityPresets.cookie('sid'), .basic(), .apiKeyQuery(), .oauth2(...), .openIdConnect(url)
  },

  // Optional: required by every route unless the route says otherwise
  security: [{ Session: [] }, { Bearer: [] }],

  // Optional: your own auth middleware, by name -> the scheme(s) it enforces
  securityMiddleware: {
    requireAuth: 'Session | Bearer',     // either is accepted
    requireAdmin: 'Session & ApiKey',    // both are required
  },
});
```

A route's security is determined in this order:

1. JSDoc on the route: `@security Bearer`, `@security Session | Bearer`, `@security OAuth2 read:users`, raw JSON (`@security [{"Bearer": []}]`), or `@public`.
2. Auth middleware passed to the route: `app.get('/me', requireAuth, handler)`.
3. Auth middleware applied with `app.use(pattern, ...)` on the app or any parent app it is mounted in. As in Hono, middleware only applies to routes registered after it (within the same file).
4. The global `security` from the config.

Auth that is checked inside the handler (for example `if (!session) throw ...`) cannot be seen by static analysis. Add `@security <scheme>` to that route, or `@public` for one that must stay open, such as a login endpoint.

Hono's built-in `bearerAuth` (`hono/bearer-auth`), `jwt` (`hono/jwt`, including `jwt({ cookie: 'name' })`), `jwk` and `basicAuth` are detected without any configuration. A matching scheme from your config is reused, otherwise one is added. Protected operations automatically get a `401` response (disable with `documentUnauthorized: false`). When your app has an `app.onError` handler that answers a 401 with a JSON body, the `401` documents that body; otherwise it has no body. Override it per route with `@response 401 ...`. `validate` warns about any scheme name that is not defined.

**better-auth example**

```typescript
// auth middleware
export const requireAuth = createMiddleware(async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ message: 'Unauthorized' }, 401);
  c.set('user', session.user);
  await next();
});

// routes
app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw)); // add @openapi-ignore to hide it
app.use('/api/*', requireAuth);   // mapped via securityMiddleware: { requireAuth: 'Session' }
```

better-auth's own endpoints (sign-in, sign-up, session, ...) are not Hono routes. To show them, add the schema its `openAPI()` plugin produces as a second definition in Swagger UI: see [better-auth's endpoints next to yours](#8-better-auths-endpoints-next-to-yours-spec-selector).

**Trying authenticated requests in Swagger UI**
- Bearer tokens and API keys: click *Authorize* and paste the value. Set `persistAuthorization: true` to keep them across reloads (they are stored in `localStorage`).
- Cookies (better-auth, other sessions): browsers do not allow Swagger UI to set the `Cookie` header itself. Serve the docs from the same origin as the API and sign in through your app first; the browser then sends the cookie automatically. If the docs are on a different origin, pass `withCredentials: true` and enable CORS with `credentials: true` and an explicit `origin` on the API.

```typescript
app.get('/docs', swaggerUI({ url: '/docs/openapi.json', withCredentials: true, persistAuthorization: true }));
```

### 6. drizzle-zod and other generated schemas

Schemas from `drizzle-zod` (`createSelectSchema`, `createInsertSchema`, `createUpdateSchema`) are supported without extra configuration:

```typescript
export const ProductInsert = createInsertSchema(products, {
  name: (s) => s.min(3).describe('Product name'), // read: minLength 3 + description
  price: z.number().int().positive(),             // read: used as-is, like drizzle-zod does
}).omit({ id: true, createdAt: true });           // .omit/.pick/.extend/.partial all work
```

- The column shape (types, nullability, which fields are optional on insert/update) comes from the schema's TypeScript type.
- Refinements written inline in the second argument are read from the code and applied per column.
- Constraints that exist only at runtime are not included: database-level checks, and refinements built dynamically (e.g. passed in as a variable from another function). Add them with an inline refinement or `@openapi-override` if you need them in the docs.
- `drizzle-zod` types columns through Node's `Buffer`, so the project needs `@types/node` installed; without it every column is typed as `Buffer` and the docs are wrong.

The same TypeScript-type fallback applies to any schema the generator cannot read as code (a schema from a package, a helper declared in a `.d.ts`, a custom builder). It is reported as an info diagnostic (shown with `--verbose`) instead of being left empty.

### 7. Response helpers, envelopes and errors

#### Start here: how a response gets documented

The generator never runs your code. It reads it the way TypeScript does, and for every `return` in a handler it asks one question: *what type is this?* Everything below is just a different way of giving it that type. Start with the first way and move down only when you need to.

**1. Return `c.json(...)`. Nothing extra to write.**

```ts
app.get('/products/:id', async (c) => {
  const product = await findProduct(c.req.param('id'));   // Product | undefined
  if (!product) return c.json({ message: 'Not found' }, 404);
  return c.json(product);
});
```

TypeScript knows `product` is a `Product` once the `undefined` case has returned, so the docs get a 200 with the `Product` shape and a 404 with `{ message: string }`. This is the right default for most routes.

**2. Use your own response helper.** Most projects send every response through one function, so the envelope (`code`, `message`, `data`) is written once:

```ts
// lib/http.ts, written once
export interface ApiResponseBody<T> { code: number; message: string; data: T | null }

export const ApiResponse = <T>(c: Context, input: { code: ContentfulStatusCode; message: string; data?: T }) =>
  c.json<ApiResponseBody<T>>({ code: input.code, message: input.message, data: input.data ?? null }, input.code);

// in a route
app.get('/products/:id', async (c) => {
  const product = await getProduct(c.req.param('id'));   // throws NotFoundError (404) when missing
  return ApiResponse(c, { code: 200, message: 'Product retrieved', data: product });
});
```

The docs get a 200 whose body is `ApiResponseBody<Product>`: TypeScript fills in `T` from the `data` you pass, so every route gets its own correct body. The status comes from the `code` you pass (`code: 404` documents a 404). The 404 from `getProduct` is found because the service throws an error with a known status (see below).

The one rule: let the helper return what `c.json(...)` returns. If you annotate it as returning `Response`, or cast it, the type is lost and the body shows as untyped.

**3. Use `typed()` when you want a named schema.**

```ts
import { typed } from 'hono-swagger/helpers';

const Product = z.object({ id: z.string(), name: z.string(), price: z.number() });

app.get('/products/:id', async (c) => typed(c, Product, await getProduct(c.req.param('id'))));
```

With `c.json`, the body schema is written out inline wherever it is used. With `typed()` it appears once as `Product` and every route points to it, and TypeScript checks the data against the schema. At runtime `typed()` is exactly `c.json(data, status)`: it does not validate anything. Use it when you want a reusable name, or when a Zod schema already describes the response.

Schemas are named after their variable. To pick another name, use Zod's own `id`: `const type = z.enum(['a', 'b']).meta({ id: 'SessionType' })`.

**4. Add a `@response` comment when the generator cannot see it.**

```ts
/**
 * @response 429 {RateLimitError} Too many requests
 */
app.post('/login', handler);
```

The generator cannot know about a status that is only computed while the server runs, or a response that middleware sends from `app.use(...)`. A comment states it explicitly.

**Which one?** Use 1 or 2 by default. Open Swagger UI: if the shapes are right, you are done. If you want a schema to show up under a name, use 3. If a response is missing, use 4.

If the generator cannot work out a type (for example the data is typed `any`), nothing breaks: that response is still listed with its status, with an empty body schema that means "any JSON".

**Requests** are described by `zValidator`, because the generator reads that call:

```ts
// The docs get the uuid format, and a 400 is added automatically
app.get('/products/:id', zValidator('param', z.object({ id: z.string().uuid() })), async (c) => {
  const { id } = c.req.valid('param');
  ...
});
```

Prefer `zValidator('json' | 'query' | 'param' | 'header' | 'form' | 'cookie', Schema)` for anything you want in the docs.

##### Requests without a validator

Inputs that your own code reads are documented too, as long as a Zod schema checks them. This works in the handler and in helpers that receive `c`, up to three calls deep:

```ts
export const parseCampusId = (c: Context) => {
  const result = z.coerce.number().int().positive().safeParse(c.req.query('campusId'));
  if (!result.success) throw new AppError(400, 'Invalid campusId');
  return result.data;
};

app.get('/days', (c) => c.json(listDays(parseCampusId(c))));   // required query parameter campusId
```

- `c.req.query('x')`, `c.req.queries('x')`, `c.req.param('x')` and `c.req.header('x')` are read, with `parse` or `safeParse`. `Schema.parse(c.req.query())` and `Schema.parse({ page: c.req.query('page') })` document every field. In `Schema.parse({ ...c.req.query(), userId })`, `userId` is left out, because the client does not send it.
- The input is required only when a bad value ends the request: with `safeParse`, when the failed result throws or returns an error response; with `parse`, unless a `try`/`catch` accepts it. It is optional when the check is skipped for a missing value (`if (raw) schema.parse(raw)`).
- Form bodies read with `c.req.formData()` or `c.req.parseBody()`: entries used as a `File` become file fields (`form.getAll('x')` a list of files), and `schema.parse(fields)` adds the other fields. When a form is parsed with one of several schemas, only the fields all of them require are required.
- A JSON body parsed as a whole, `schema.parse(await c.req.json())`, is documented like `zValidator('json', schema)`, also when it is stored in a variable first. It is optional when a bad or missing body is accepted (`safeParse` with a fallback, or `c.req.json().catch(() => ({}))`).
- Not documented: a value read without a schema (`c.req.query('x')` alone), JSON fields parsed one by one, and the body of a route that reads both JSON and a form. Use `zValidator`, or `@body`.
- No 400 is added for these, because your own code decides what a failure answers. An error it throws is documented like any other.

When an upload is too indirect to follow, state it:

```ts
/**
 * Import days
 * @body multipart/form-data {ImportOptions}
 * @formFile file The CSV to import
 */
app.post('/days/import', importDays);
```

Organized response code is documented without extra annotations:

```typescript
// Helpers: body and status come from the TypedResponse that c.json() returns (generics resolved per call)
export const ok = <T>(c: Context, data: T) => c.json<ApiResponse<T>>({ success: true, message: 'OK', data });
export const fail = (c: Context, message: string, status: 400 | 404 | 409) => c.json<ErrorResponse>({ success: false, message }, status);

app.get('/users/:id', async (c) => {
  const user = await userService.get(c.req.param('id')); // throws NotFoundError -> 404 documented
  return ok(c, user);                                    // 200 ApiResponse<User>
});

// Errors: the status comes from the error class, the body from your onError handler
class AppError extends Error { constructor(public status: 400 | 404 | 409, message: string) { super(message); } }
class NotFoundError extends AppError { constructor(what: string) { super(404, `${what} not found`); } }
app.onError((err, c) => err instanceof AppError
  ? c.json({ success: false, message: err.message }, err.status)
  : c.json({ success: false, message: 'Internal error' }, 500));
```

- **Helpers** (functions, static methods, class methods) are recognized when they receive the context `c`. If a helper is declared as returning a plain `Response`, its body is read instead.
- **Status set with `c.status(201)`** before `c.json(...)` is used when it is in the same block as the response and no status is passed to `c.json`. It is read only where `c.json`, `c.text`, `c.html` or `c.body` is called in that same function. For a helper such as `ok(c, data)`, pass the status to the helper instead (`ok(c, data, 201)`): the status the call passes is the one documented. When the call leaves it out, the default written on the parameter (`status = 200`) is documented.
- **Middleware responses** (a 403 from a role check, a 429 from a rate limiter) are documented for middleware passed on the route by name (`app.get('/x', requireAdmin, handler)`). For middleware created by a call (`requireRole('admin')`) or applied with `app.use(...)`, add `@response 403 {...}` to the routes it protects.
- **Validator hooks**: for `zValidator('json', Schema, (result, c) => { if (!result.success) return c.json({...}, 422) })` the hook's responses replace the generic 400.
- **Other content types**: the `Content-Type` passed to `c.body(csv, 200, { 'Content-Type': 'text/csv' })` or set before it with `c.header('Content-Type', ...)` is documented, also in helpers. Without one, `c.body()` is `application/octet-stream`. `c.text()` and `c.html()` only take a content type from their third argument (`c.text(csv, 200, { 'Content-Type': 'text/csv' })`), because Hono replaces any other. A returned `new Response(body, { status, headers })` or `Response.json(data)` is read the same way.
- **Generic interfaces and classes** (`ApiResponse<T>`, `Paginated<T>`, `c.json<ApiResponse<User>>(...)`, `satisfies`) are documented with `T` filled in. Class instances are documented the way `JSON.stringify` outputs them: getters, methods and `#private` fields are left out, and `toJSON()` is respected.
- **Thrown errors**: the status is read from `new AppError(404, ...)`, from subclasses (`super(404, ...)`) or from fields (`status = 404`). Errors thrown inside services the handler calls are found up to three calls deep. The body is whatever the closest `app.onError` returns for that status. Without `onError`, only `HTTPException` is documented (as text), because Hono answers every other error with a plain 500.
- A thrown error whose status is only known at runtime, or one thrown deeper than three calls, is not documented. Add it with `@response 404 {ErrorSchema}`.

### 8. better-auth's endpoints next to yours (spec selector)

better-auth's own routes (`/api/auth/sign-in/email`, ...) are not Hono routes, and they would only add noise to your API's docs. Swagger UI can show them as a second definition instead, picked from a dropdown at the top of the page. Your spec stays clean.

**1. Enable the plugin** in your better-auth setup: `plugins: [openAPI()]` (from `better-auth/plugins`).

**2a. Offline (static docs):** save its schema once, with your dev server running and better-auth's database tables created (`npx @better-auth/cli migrate`; without them the server answers `500`), and again when you add or remove an auth plugin. Commit the file:

```bash
npx hono-swagger auth-schema http://localhost:3000/api/auth/open-api/generate-schema
# -> auth.openapi.json
```

```typescript
export default defineConfig({
  entry: 'src/index.ts',
  swaggerUi: {
    primaryName: 'Application API',                              // default: info.title
    specs: [{ name: 'Better Auth', file: 'auth.openapi.json' }], // copied next to openapi.json
  },
});
```

`generate` and `watch` stay offline: the build never needs a running server, a database or your auth module, so CI and deploys work. Keep the file outside `outputDir` (`clean` deletes that folder). A missing file is a warning, not a crash, and its entry is left out of the selector.

**2b. Live:** point at the endpoint instead. It works when the docs are served by your app (same origin):

```typescript
swaggerUi: { specs: [{ name: 'Better Auth', url: '/api/auth/open-api/generate-schema' }] }
```

**Serving the docs from your own app**: the `swaggerUI()` helper takes the same selector:

```typescript
app.get('/docs', swaggerUI({
  urls: [
    { name: 'Application API', url: '/docs/openapi.json' },
    { name: 'Better Auth', url: '/api/auth/open-api/generate-schema' },
  ],
}));
```

`auth-schema` also accepts `--header "Cookie: ..."` for protected schema endpoints and `--out <file>`, and works for any other OpenAPI document you want in the selector.

## Configuration Reference

| Option | Default | Description |
|---|---|---|
| `info`, `servers`, `tags`, `externalDocs` | | Copied into the document |
| `entry` | detected | File(s) that serve the app, e.g. `'src/index.ts'`. Imports are followed from here |
| `include` | - | Globs to scan instead of following imports (file-based routing). Ignored when `entry` is set |
| `exclude` | `[]` | Globs never scanned and not followed from the entry (e.g. a dev-only router) |
| `tsconfig` | `./tsconfig.json` if present | Used to resolve path aliases and library types |
| `outputDir` | `./docs` | Relative to the config file |
| `formats` | `['json', 'yaml']` | Writes `openapi.json` and/or `swagger.yaml` |
| `swaggerUi` | `true` | `false`, or `{ enabled, title, cdn, persistAuthorization, withCredentials, specs, primaryName, options }`. `specs` adds a definition selector, see [section 8](#8-better-auths-endpoints-next-to-yours-spec-selector) |
| `securitySchemes`, `security`, `securityMiddleware` | | See [Authentication](#5-authentication) |
| `apiDocs` | `{ enabled: true }` | `{ enabled: false }` writes no documents and no UI page. See [Keeping the docs out of production](#keeping-the-docs-out-of-production) |
| `autoDetectAuth` | `true` | Detect Hono's bearer/jwt/jwk/basic auth middleware |
| `documentUnauthorized` | `true` | Add `401` to protected operations |
| `validators` | `[]` | Extra function names that behave like `zValidator(target, schema)` |
| `inferResponses` | `true` | Infer `c.json()` response schemas from TypeScript types |
| `validationErrorResponse` | zod-validator's error shape for your Zod version | Schema of the automatic `400`, or `false`. With Zod 4 the error is `{ name, message }`; with Zod 3 it also has `issues` |
| `unresolvedThreshold` | `0` | Max % of unresolved routes for `validate --ci` / `generate --strict` |

The config file can be `openapi.config.{ts,mts,cts,js,mjs,cjs,json}`. It may also export an (async) function returning the config. Use `--config <path>` to point at a different file.

## Programmatic API

```typescript
import { generate } from 'hono-swagger';

const { document, diagnostics } = await generate({ write: false });
```

## CLI Reference

`hono-swagger` comes with several handy CLI commands:

- **`npx hono-swagger generate [--strict] [--verbose]`**
  Scans your codebase and writes the OpenAPI spec. It lists unresolved routes and warnings. `--strict` exits non-zero on warnings or when unresolved routes exceed `unresolvedThreshold`.
  
- **`npx hono-swagger watch`**
  Runs in the background, watching your TypeScript files for changes and automatically regenerating the docs. Perfect for local development! If an edit leaves a route that used to resolve unresolvable (a router file saved half-way, for example), it keeps the previous docs instead of publishing a spec without that route, and prints what could not be resolved.
  
- **`npx hono-swagger validate [--ci]`**
  Scans without writing files and reports unresolved routes, unsupported schemas, undefined security schemes, undeclared path parameters and broken `$ref`s. `--ci` exits non-zero only when unresolved routes exceed `unresolvedThreshold`; warnings do not fail it (`generate --strict` also fails on warnings).
  
- **`npx hono-swagger serve --port 8080 [--host 127.0.0.1]`**
  Spins up a lightweight static HTTP server specifically for hosting the generated Swagger UI (useful if you don't want to serve it directly through your Hono app).
  
- **`npx hono-swagger auth-schema <url> [--out auth.openapi.json] [--header "Name: value"]`**
  Downloads an OpenAPI document from a running server (better-auth: `/api/auth/open-api/generate-schema`) so it can be listed in `swaggerUi.specs`. Alias: `fetch-schema`.

- **`npx hono-swagger clean`**
  Deletes the generated `outputDir`. It refuses to delete a directory that contains the project.

All commands accept `-c, --config <path>`.
