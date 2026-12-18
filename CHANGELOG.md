# Changelog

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
