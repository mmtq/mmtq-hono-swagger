# Changelog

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
