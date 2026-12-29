# Changelog

## Unreleased

The generated document changes for apps that use the patterns below.

### Added
- A JSON body parsed with a schema (`schema.parse(await c.req.json())`, `safeParse`, or through a variable) is documented as the request body.

### Fixed
- A response helper with a default status (`code = 200`) documents that status when the call leaves it out, not every status the helper accepts.
- Schemas destructured from a function that returns fields (`const { page, limit } = listQueryFields()`) keep their constraints and defaults.
- A config that imports source files using named imports such as `import { z } from 'zod'` loads; it failed with `Cannot read properties of undefined`.
- A status with several causes names every message, not only the first. A validated route that also answers 400 itself keeps the validation error.

## 1.1.0

The generated document changes for apps that use the patterns below: more parameters and request bodies, and more exact response schemas. Clients generated from it may change too.

### Added
- Query, path and header inputs that a handler or a helper reads from the context and checks with Zod (`schema.safeParse(c.req.query('campusId'))`) are documented.
- Form bodies read with `c.req.formData()` or `c.req.parseBody()` are documented, also through helpers: files, and the fields parsed with a schema.
- `@body` and `@formFile` JSDoc tags state a request body the generator cannot see.
- `.meta({ id: 'SessionType' })` sets the component name of a schema.

### Fixed
- Fields from a function are no longer dropped: `z.object({ ...listQueryFields(keys) })`, `z.object(fields)`, `.extend(fields())`, and shapes passed to a schema factory. Factories can take an options object, and can be used inside themselves (`page(page(Item))`). Factory arguments are used in `z.enum(keys)`, `z.literal(x)`, `.min(x)`, `.max(x)` and `.default(x)`.
- Bodies sent through a response helper keep their original types: `Date` is `date-time`, and `unknown` is an empty schema instead of a deeply nested one.
- A property typed as any HTTP status (`code: ContentfulStatusCode`) is an `integer` instead of a list of every status.
- Fields added under a condition, `...(admin ? { role } : {})` or `...(admin && { role })`, are no longer dropped: the branch that applies is used, or the fields are optional when the condition is not known.
- A returned `new Response(...)` or `Response.json(...)` documents its status, content type and data; it was an empty 200.
- `c.body()`, `c.text()` and `c.newResponse()` document the `Content-Type` they are sent with. In a helper, `c.body()` had no content at all.
- Two validators for the same target on one route are both documented; only the last one was.
- `.extend()` with fields added under a condition keeps the base field those would replace.
- A factory option that may come from an object the generator cannot read (`sortBy({ ...options })`) is left out of the schema instead of documented with its default.

### Internal
- CI also runs the tests with Hono 5.

## 1.0.0

First stable release. Route, schema and spec generation are unchanged since rc.4.

### Added
- Swagger UI: every operation has a **Copy JSON** button that copies that route's OpenAPI JSON (`{ "<path>": { "<method>": ... } }`, `$ref`s resolved). Works in both the generated `index.html` and the `swaggerUI()` helper.

### Removed
- `apiResponse` and `paginatedApiResponse` from `hono-swagger/helpers` (both were deprecated). Build response envelopes with Zod schema factories instead, e.g. `const ApiResponse = <T extends z.ZodTypeAny>(data: T) => z.object({ status: z.literal('ok'), data })`.

### Internal
- Removed unused code: the `normalizePath` and `extractPathParams` compatibility functions, the stray `ts` re-exports, an unused import, and the leftover `typed-extractor` module.

## 1.0.0-rc.4

- Response helpers that take the status as an argument or in an options object (`ApiResponse(c, { code: 404, ... })`, `fail(c, msg, 404)`) document the status the call passes, not every status the helper accepts.
- A path parameter pattern such as `/:id{[0-9]+}` is written anchored (`^(?:[0-9]+)$`), the way Hono matches it.
- `info` note for a route that answers 401 but has no security requirement (auth checked inside the handler).
- A `c.status(201)` call before `c.json(...)` in the same block now sets the documented status (it used to be 200).
- `zValidator` hooks: the responses a hook returns, or the error it throws (for example a 422), replace the generic 400. The 400 stays for validators on the same route that have no hook.
- Errors thrown in a function that the handler reaches both directly and through a deeper call chain are no longer skipped.
- When a router is never mounted into the served app, the warning and the summary line now say how many operations are left out, and, when a `.route()` mount could not be resolved, `validate --ci` counts them in its percentage.
- `apiDocs({ file })` answers 503 with a message pointing at `hono-swagger generate` when the file does not exist yet, instead of a bare 500.
- `auth-schema` also suggests `npx @better-auth/cli migrate` on any 500, since a custom `onError` can hide better-auth's own message.

### Fixed
- A `swaggerUi.specs` entry whose `file` is missing is now left out of the Swagger UI selector (it used to be listed and 404 when selected). With no usable extra spec the page has no selector.
- `watch` no longer publishes a spec that has lost routes because a file was caught mid-save: when a route that resolved before can no longer be resolved, the previous docs are kept and the problem is printed. It also waits for a file write to finish before scanning.
- The automatic `401` on protected operations now documents the body your `app.onError` handler returns for a 401 (it had no body).
- The automatic `400` follows your Zod version: Zod 4 sends `{ name, message }`, Zod 3 also has `issues`.
- `z.null()`, `A | null` unions and TypeScript `null` types are written as valid OpenAPI 3.0: `nullable` always has a `type`, and a Zod `string | null` is the string schema with `nullable: true`. Strict validators such as Redocly accept them. A value TypeScript infers as plain `null` (for example `{ note: null }` in an untyped object) stays null-only, so annotate its type.
- `auth-schema` quotes what the server answered on errors and recognizes better-auth's missing database tables (run `npx @better-auth/cli migrate`).
- Types for `hono-swagger/helpers` resolve under the legacy `moduleResolution: "node"` (`typesVersions`).

### Changed
- `package.json` `bin` path without the leading `./` (newer npm warned about it).

## 1.0.0-rc.3

### Renamed
- The package is now published as **`hono-swagger`** (was `@mmtq/hono-swagger`). Replace the dependency and the imports: `hono-swagger`, `hono-swagger/helpers`. The CLI command is unchanged.

### Added
- **Swagger UI definition selector**: show other OpenAPI documents (for example better-auth's endpoints) in a dropdown next to your own API, without merging them into your spec. Config: `swaggerUi.specs`, `swaggerUi.primaryName`. Runtime: `swaggerUI({ urls })`.
- `hono-swagger auth-schema <url>` (alias `fetch-schema`): saves better-auth's OpenAPI schema to a local file so builds stay offline.
- **Docs switches, like Spring Boot's**: `apiDocs()` helper to serve the OpenAPI document, and `enabled` on both `apiDocs()` and `swaggerUI()`. Off by default when `NODE_ENV=production`. Build-time counterparts: `swaggerUi.enabled` and `apiDocs.enabled`.
- Routes that use `apiDocs()` or `swaggerUI()` are left out of the generated document automatically (`@openapi-ignore` is no longer needed on them).
- `watch` regenerates when a local spec file listed in `swaggerUi.specs` changes.

### Changed
- `zod` (used only to validate `openapi.config.ts`) is now `^4.6.7`. This removes a high-severity `npm audit` finding that Zod 3 carries. Your own app can keep using Zod 3 or Zod 4: your schemas are read statically and are not affected.
- `swaggerUI()` no longer requires `url` when `urls` is given.

## 1.0.0-rc.2
First release candidate of the rewritten generator: entry-mode scanning, drizzle-zod support, watch mode, response helpers and errors, loop expansion.
