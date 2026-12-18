# `@mmtq/hono-swagger` — Complete Project Documentation

> **Version:** `1.0.0-rc.1` | **Package:** `@mmtq/hono-swagger` | **Target Stack:** Node.js / Hono / Zod / TypeScript

---

## Table of Contents

1. [Project Overview & Goals](#1-project-overview--goals)
2. [Problem Statement](#2-problem-statement)
3. [Core Design Principles](#3-core-design-principles)
4. [High-Level Architecture](#4-high-level-architecture)
5. [Technology Stack & Dependency Rationale](#5-technology-stack--dependency-rationale)
6. [Repository Structure](#6-repository-structure)
7. [Module Deep-Dive](#7-module-deep-dive)
   - [7.1 Config Layer](#71-config-layer)
   - [7.2 Core — Intermediate Representation (IR)](#72-core--intermediate-representation-ir)
   - [7.3 Core — Zod Extractor](#73-core--zod-extractor)
   - [7.4 Core — JSDoc Parser](#74-core--jsdoc-parser)
   - [7.5 Core — Envelope Matcher](#75-core--envelope-matcher)
   - [7.6 Core — OpenAPI Assembler](#76-core--openapi-assembler)
   - [7.7 Adapters — Hono Route Extractor](#77-adapters--hono-route-extractor)
   - [7.8 Adapters — Validator Extractor](#78-adapters--validator-extractor)
   - [7.9 Adapters — Typed Response Extractor](#79-adapters--typed-response-extractor)
   - [7.10 CLI Layer](#710-cli-layer)
   - [7.11 Helpers (Runtime Package)](#711-helpers-runtime-package)
   - [7.12 Output Writers](#712-output-writers)
8. [End-to-End Data Flow](#8-end-to-end-data-flow)
9. [Key Engineering Decisions](#9-key-engineering-decisions)
10. [API Surface & Configuration Reference](#10-api-surface--configuration-reference)
11. [Testing Strategy](#11-testing-strategy)
12. [Build & Publishing Pipeline](#12-build--publishing-pipeline)
13. [Known Limitations & Future Work](#13-known-limitations--future-work)
14. [Interview Q&A Reference](#14-interview-qa-reference)

---

## 1. Project Overview & Goals

**`@mmtq/hono-swagger`** is a **build-time, static analysis tool** that automatically generates OpenAPI 3.x specifications from a [Hono](https://hono.dev/) + [Zod](https://zod.dev/) codebase — **with zero runtime overhead**.

### Primary Goals

| Goal | Description |
|------|-------------|
| **Zero Runtime Cost** | All documentation generation happens at build/dev time using static AST analysis. No reflection, no metadata injection, no decorators in production code. |
| **Single Source of Truth** | Developers write standard Hono routes and Zod schemas. The tool reads those — nothing else. No wrapper functions, no duplicated schema definitions. |
| **Type-Safe Responses** | The `typed()` helper enforces at compile-time that the actual data returned from a handler matches its declared Zod schema. |
| **First-Class DX** | Ships with a CLI, watch mode, a validate command, and a zero-dependency Swagger UI middleware. |

---

## 2. Problem Statement

### The Documentation Maintenance Trap

Most documentation solutions for REST APIs fall into one of two categories:

**Category A — Runtime annotation** (e.g., `tsoa`, `@nestjs/swagger`):
- Wrap every route in a descriptor object or decorator.
- Documentation schema is duplicated and can drift from the actual implementation.
- Adds runtime overhead (reflection, metadata parsing).

**Category B — Manual OpenAPI YAML/JSON**:
- Entirely separate file that is maintained by hand.
- Almost always drifts from reality. No compile-time guarantees.

### The Solution

`@mmtq/hono-swagger` takes a different approach: **parse the TypeScript AST at build time** to derive the API contract directly from the source code. The developer writes idiomatic Hono code; the tool figures out the rest.

---

## 3. Core Design Principles

### P1 — AST-First, Not Reflection-First

The tool uses **`ts-morph`** (a TypeScript Compiler API wrapper) to traverse the concrete syntax tree of the project at build time. It never `import()`s or `require()`s the user's source files at runtime — it only reads them as text parsed into an AST.

### P2 — Layered Intermediate Representation (IR)

The pipeline has a clean separation between:
1. **Extraction** — raw AST → typed IR (`IRRoute`, `IRSchema`, `IRResponse`)
2. **Assembly** — IR → OpenAPI 3.x Document object

This separation makes it easy to swap the downstream assembler (e.g., generate AsyncAPI) or the upstream adapter (e.g., support Express or Fastify in the future).

### P3 — Adapter Pattern for Framework Coupling

Framework-specific logic (Hono's `app.get()`, `zValidator()`, `app.route()`) lives exclusively inside `src/adapters/hono/`. The `core/` module is framework-agnostic and works on abstract IR types.

### P4 — Progressive Enhancement via JSDoc

Developers opt in to richer documentation incrementally using standard JSDoc tags. No mandatory wrappers. A route with zero JSDoc still gets documented with its path, method, parameters, request body, and typed responses.

---

## 4. High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                          CLI  (commander)                                   │
│  generate │ watch │ validate │ serve │ clean                                │
└────────────────────────────┬────────────────────────────────────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                       Config Loader (jiti)                                  │
│  Reads openapi.config.ts → validates with Zod → produces Config object      │
└────────────────────────────┬────────────────────────────────────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                   Project Loader  (ts-morph Project)                        │
│  Adds SourceFiles from glob patterns (include/exclude)                      │
└────────────────────────────┬────────────────────────────────────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                         Scanner / Route Extractor                           │
│                                                                             │
│  ┌──────────────────────┐  ┌─────────────────┐  ┌──────────────────────┐   │
│  │  Route Extractor     │  │ Validator        │  │  Typed Response      │   │
│  │  (Hono Adapter)      │  │ Extractor        │  │  Extractor           │   │
│  │  • Detects app.get() │  │ • Parses         │  │  • Detects typed()   │   │
│  │  • app.route()       │  │   zValidator()   │  │  • Extracts Zod      │   │
│  │  • Path params       │  │   calls          │  │    schema + status   │   │
│  │  • Mount resolution  │  │ • Classifies:    │  │    code              │   │
│  │  • JSDoc hints       │  │   json/query/    │  │                      │   │
│  └──────────┬───────────┘  │   header/form    │  └──────────────────────┘   │
│             │              └─────────────────┘                              │
│             ▼                                                               │
│  ┌──────────────────────┐  ┌─────────────────┐                             │
│  │  Zod Extractor       │  │  JSDoc Parser    │                             │
│  │  • Recursive AST     │  │  • @summary      │                             │
│  │    walk              │  │  • @description  │                             │
│  │  • Produces JSON     │  │  • @tags         │                             │
│  │    Schema            │  │  • @security     │                             │
│  │  • Chained methods   │  │  • @deprecated   │                             │
│  │  • Schema refs       │  │  • @openapi-*    │                             │
│  └──────────────────────┘  └─────────────────┘                             │
│                                    │                                        │
│                   Produces: ValidationResult { resolved, flagged, ...}      │
└────────────────────────────┬────────────────────────────────────────────────┘
                             │  IRRoute[]
                             ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                       OpenAPI Assembler                                     │
│  • Converts IRRoute[] → OpenAPIV3.Document                                  │
│  • Handles $ref de-duplication in components/schemas                        │
│  • Auto-injects 400 Bad Request for validated routes                        │
│  • Merges securitySchemes from config                                        │
└────────────────────────────┬────────────────────────────────────────────────┘
                             │  OpenAPIV3.Document
                             ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                          Output Writers                                      │
│  json-writer.ts  │  yaml-writer.ts  │  swagger-ui.ts                        │
│  docs/openapi.json  docs/openapi.yaml  docs/index.html                      │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## 5. Technology Stack & Dependency Rationale

| Dependency | Role | Why Chosen |
|------------|------|------------|
| **`ts-morph`** | TypeScript AST traversal | High-level, ergonomic API over the raw TS compiler. Provides `TypeChecker`, `SourceFile`, node type guards, and symbol resolution. |
| **`zod`** | Config validation + type inference | The project itself uses Zod to validate `openapi.config.ts`. Creates dogfooding alignment. |
| **`jiti`** | Load `.ts` config without pre-compiling | Allows users to write `openapi.config.ts` with TypeScript types and have it executed directly by the CLI — no `tsx` or `ts-node` required. |
| **`commander`** | CLI argument parsing | Industry-standard, lightweight, well-typed. |
| **`chokidar`** | File system watching | Cross-platform, reliable, debounce-friendly. Used for `watch` command. |
| **`js-yaml`** | YAML serialization | De-facto standard for YAML in Node.js. |
| **`openapi-types`** | TypeScript types for OpenAPIV3 | Ensures the assembled document is structurally correct before it's written to disk. |
| **`zod-to-json-schema`** | (Available, not used by default) | Potential future integration for more complete schema mapping. |
| **`typescript`** | Peer / build | Required for ts-morph to operate. |

### Peer Dependencies (User Must Provide)

- `hono ^4.x` — The web framework being documented
- `zod ^3.x` — The schema library being analyzed

---

## 6. Repository Structure

```
mmtq-hono-swagger/
├── src/
│   ├── scanner.ts                  # Public entrypoint: runScanner(project)
│   ├── adapters/
│   │   └── hono/
│   │       ├── route-extractor.ts  # Main Hono AST walker
│   │       ├── validator-extractor.ts  # Parses zValidator() calls
│   │       └── typed-extractor.ts  # Parses typed() response calls
│   ├── core/
│   │   ├── ir.ts                   # Intermediate Representation types
│   │   ├── zod-extractor.ts        # Recursive Zod → JSON Schema converter
│   │   ├── jsdoc-parser.ts         # JSDoc tag extractor
│   │   ├── envelope-matcher.ts     # Response wrapper pattern splicer
│   │   ├── openapi-assembler.ts    # IR → OpenAPI 3 Document
│   │   └── output/
│   │       ├── json-writer.ts      # Writes openapi.json
│   │       ├── yaml-writer.ts      # Writes openapi.yaml
│   │       └── swagger-ui.ts       # Writes static HTML Swagger UI
│   ├── config/
│   │   ├── schema.ts               # Zod schema for openapi.config.ts
│   │   └── loader.ts               # Loads config using jiti
│   └── cli/
│       ├── index.ts                # commander entry point
│       └── commands/
│           ├── generate.ts         # generate command
│           ├── watch.ts            # watch command
│           ├── validate.ts         # validate command
│           ├── serve.ts            # serve command
│           └── clean.ts            # clean command
├── helpers/
│   ├── index.ts                    # Re-exports typed() and swaggerUI()
│   ├── typed.ts                    # typed<T>() helper (zero-dep runtime)
│   └── swagger-ui.ts               # swaggerUI() Hono middleware
├── example/
│   ├── app.ts                      # Demo Hono app using typed() + swaggerUI
│   ├── products-router.ts          # Sub-router example (mount resolution)
│   └── server.ts                   # node server entry
├── tests/
│   └── zod-extractor.test.ts       # Vitest unit tests for Zod extraction
├── openapi.config.ts               # Self-documenting config (dogs its own food)
├── package.json
├── tsconfig.json                   # Main build (src/ → dist/)
└── tsconfig.helpers.json           # Separate build for helpers/ → dist/helpers/
```

---

## 7. Module Deep-Dive

### 7.1 Config Layer

**Files:** [`src/config/schema.ts`](file:///d:/hono-swagger/mmtq-hono-swagger/src/config/schema.ts), [`src/config/loader.ts`](file:///d:/hono-swagger/mmtq-hono-swagger/src/config/loader.ts)

#### `ConfigSchema` (Zod)

```typescript
const ConfigSchema = z.object({
  info: z.object({ title, version, description? }),
  servers: z.array({ url, description? }).optional(),
  outputDir: z.string().default('./docs'),
  formats: z.array(z.enum(['json', 'yaml'])).default(['json', 'yaml']),
  include: z.array(z.string()).default(['src/**/*.ts']),
  exclude: z.array(z.string()).default([]),
  securitySchemes: z.record(z.string(), z.any()).optional(),
  unresolvedThreshold: z.number().min(0).max(100).default(0),
  swaggerUi: z.boolean().default(true)
});
```

Key design: uses Zod's `.default()` to provide sensible out-of-the-box settings, so users can start with a minimal 3-field config. The `Config` type is derived via `z.output<>` and `UserConfig` via `z.input<>` — giving explicit separation between user input (optional fields) and the resolved internal representation (all fields present).

#### Config Loader Strategy

The loader first attempts `openapi.config.ts`. If found, it uses **`jiti`** — a runtime TypeScript transpiler — to `require()` the file dynamically without the user needing to compile it first. This is a significant DX win: users get full TypeScript IntelliSense in their config file at zero cost.

---

### 7.2 Core — Intermediate Representation (IR)

**File:** [`src/core/ir.ts`](file:///d:/hono-swagger/mmtq-hono-swagger/src/core/ir.ts)

The IR is the **contract** between the extraction layer (adapters) and the assembly layer (openapi-assembler). It is intentionally framework-agnostic.

```typescript
interface IRRoute {
  appId?: string;          // Unique symbol ID of the Hono app instance
  method: string;          // HTTP method (get, post, ...)
  path: string;            // OpenAPI path (with {param} notation)
  pathParams: string[];    // List of path parameter names
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  security?: any[];
  deprecated?: boolean;
  requestBody?: IRSchema;
  requestBodyType?: 'json' | 'form';
  querySchema?: IRSchema;
  headerSchema?: IRSchema;
  responses: IRResponse[];
  sourceFile: string;      // For error reporting
  sourceLine: number;
  openapiOverride?: any;   // Escape hatch for raw OpenAPI merging
}

interface IRSchema {
  name?: string;           // Variable name (for $ref generation)
  jsonSchema: any;         // JSON Schema representation
  isAnonymous: boolean;    // true = inline schema, false = $ref candidate
}
```

The `ValidationResult` type wraps the extraction output with three buckets:
- **`resolved`** — fully extracted routes ready for assembly
- **`flagged`** — extracted but with warnings (e.g., missing response schema)
- **`unresolved`** — routes that could not be statically analyzed (dynamic paths, etc.)

---

### 7.3 Core — Zod Extractor

**File:** [`src/core/zod-extractor.ts`](file:///d:/hono-swagger/mmtq-hono-swagger/src/core/zod-extractor.ts)

This is the most complex module in the project. It recursively walks a **ts-morph `Node`** (an AST node representing a Zod expression) and converts it to a **JSON Schema object**.

#### Algorithm

```
extractZodSchema(node):
  if node is Identifier:
    → follow symbol declaration → extractZodSchema(initializer)
  
  if node is CallExpression:
    propName = expression name (e.g. 'string', 'object', 'array')
    
    switch propName:
      'string'  → { type: 'string' }
      'number'  → { type: 'number' }
      'boolean' → { type: 'boolean' }
      'object'  → recurse over properties, build { type: 'object', properties, required }
      'array'   → { type: 'array', items: extractZodSchema(arg[0]) }
      'union'   → { anyOf: [...] }
      'enum'    → { enum: [...] }
      'literal' → { enum: [value] }
    
    if expression is PropertyAccess (chained method):
      baseSchema = extractZodSchema(base)
      switch propName:
        'optional'  → return baseSchema (optionality tracked at object level)
        'nullable'  → { ...base, type: [base.type, 'null'] }
        'extend'    → { type: 'object', allOf: [base, extension] }
        'pick'      → filter base.properties to picked keys
        'omit'      → filter base.properties removing omitted keys
        'email'     → { ...base, format: 'email' }
        'uuid'      → { ...base, format: 'uuid' }
        'url'       → { ...base, format: 'uri' }
        'min/max'   → minLength/maxLength/minimum/maximum/minItems/maxItems
        'default'   → { ...base, default: value }
        'describe'  → { ...base, description: '...' }
        'regex'     → { ...base, pattern: '...' }
```

**Key insight:** The extractor handles **identifier references** — if a Zod schema is declared as a named export (`export const ProductSchema = z.object(...)`) and another part of the code references `ProductSchema`, the extractor follows the TypeScript symbol through the `TypeChecker` to find the declaration, then recursively extracts it. This enables cross-file schema sharing.

#### Supported Zod Methods

| Category | Methods |
|----------|---------|
| **Primitives** | `string`, `number`, `boolean`, `any` |
| **Complex** | `object`, `array`, `union`, `enum`, `literal` |
| **Modifiers** | `optional`, `nullable`, `default`, `describe` |
| **String formats** | `email`, `url`, `uuid`, `regex` |
| **Length constraints** | `min`, `max`, `length` |
| **Schema composition** | `extend`, `merge`, `pick`, `omit` |

---

### 7.4 Core — JSDoc Parser

**File:** [`src/core/jsdoc-parser.ts`](file:///d:/hono-swagger/mmtq-hono-swagger/src/core/jsdoc-parser.ts)

Walks up the AST from a call expression to find the nearest enclosing **statement node** that carries JSDoc. Extracts structured hints:

| JSDoc Tag | Effect |
|-----------|--------|
| `@summary <text>` | Sets `operation.summary` |
| `@description <text>` | Sets `operation.description` |
| `@tags <a, b, c>` | Sets `operation.tags` |
| `@security [{"SchemeName": []}]` | Sets `operation.security` (JSON array) |
| `@deprecated` | Sets `operation.deprecated = true` |
| `@openapi-ignore` | Skips this route entirely |
| `@openapi-override {...}` | Deep-merges raw OpenAPI JSON into the operation |

The `@openapi-override` tag is an **escape hatch** for edge cases the extractor can't handle (e.g., file upload with `multipart/form-data` binary fields). It allows raw OpenAPI JSON to be merged at the operation level.

---

### 7.5 Core — Envelope Matcher

**File:** [`src/core/envelope-matcher.ts`](file:///d:/hono-swagger/mmtq-hono-swagger/src/core/envelope-matcher.ts)

Handles response wrapper patterns like:

```typescript
const envelope = (data: UserSchema) => z.object({ status: z.literal('ok'), data });
```

The matcher structurally analyzes the arrow function, extracts the envelope's JSON Schema, then **splices** the inner schema into the "hole" (the property matching the parameter name). This allows users to define a single wrapper pattern and reuse it across all routes without duplicating the wrapper in every response schema.

---

### 7.6 Core — OpenAPI Assembler

**File:** [`src/core/openapi-assembler.ts`](file:///d:/hono-swagger/mmtq-hono-swagger/src/core/openapi-assembler.ts)

Converts the `IRRoute[]` array into a valid `OpenAPIV3.Document`. Key behaviors:

#### Schema De-duplication (`resolveSchema`)

When a named schema (e.g., `UserSchema`) is encountered:
1. Check if `components/schemas/UserSchema` already exists.
2. If it exists and is **identical** (via `JSON.stringify` comparison), reuse the `$ref`.
3. If it exists but is **different** (name collision), append a suffix (`UserSchema_2`).
4. Return a `$ref` object pointing to the component.

Anonymous schemas (inline Zod objects) are always inlined.

#### Auto-injection of 400 Response

Any route with a `requestBody`, `querySchema`, or `headerSchema` automatically gets a `400 Bad Request` response documenting the Zod error format. This is consistent with how `@hono/zod-validator` behaves at runtime.

#### Path Parameter Normalization

Converts Hono's `:id` syntax to OpenAPI's `{id}` syntax via a simple regex replace.

---

### 7.7 Adapters — Hono Route Extractor

**File:** [`src/adapters/hono/route-extractor.ts`](file:///d:/hono-swagger/mmtq-hono-swagger/src/adapters/hono/route-extractor.ts)

This is the main AST walker. It iterates every source file and every `CallExpression` node.

#### Route Detection

For each `CallExpression`:
1. Check if it's a **property access** (e.g., `app.get()`).
2. Check if the method name is in the HTTP method list (`get`, `post`, `put`, `patch`, `delete`, `options`, `head`).
3. Resolve the **`appId`** by following the TypeScript symbol of the receiver (`app`) to its declaration. The declaration's file path + start position serves as a unique stable ID.
4. Extract the path argument — supports:
   - String literals: `'/users'`
   - Variable references: `const PATH = '/users'; app.get(PATH, ...)`
   - Template literals: `` app.get(`/v${VERSION}/users`, ...) `` (if all interpolations resolve statically)

#### Sub-router Mount Resolution

Hono's `app.route('/prefix', subRouter)` mounts a sub-router. The extractor:
1. Detects `app.route()` calls and records a `Mount { prefix, appId, mountedAppId }`.
2. After collecting all routes, runs an iterative resolution loop (up to 10 iterations to support nested mounts).
3. For each mount, copies routes from the sub-router, prepends the prefix, and adds them to the parent app.
4. Routes belonging to sub-routers that are mounted somewhere are **excluded** from the final output — only the resolved, prefixed versions appear.

#### Path Resolution: Static vs. Dynamic

- **Static paths** → fully resolved → added to `result.resolved`
- **Dynamic paths** (runtime-computed) → added to `result.unresolved` with a reason string
- **Dynamic mounts** (sub-router assigned at runtime) → also flagged as unresolved

---

### 7.8 Adapters — Validator Extractor

**File:** [`src/adapters/hono/validator-extractor.ts`](file:///d:/hono-swagger/mmtq-hono-swagger/src/adapters/hono/validator-extractor.ts)

Specifically looks for `zValidator(target, schema)` call expressions. Extracts:
- `target`: `'json'` | `'query'` | `'header'` | `'param'` | `'form'` | `'cookie'`
- `schema`: runs through `extractZodSchema()` to produce JSON Schema
- `isAnonymous`: `false` if the schema is a named identifier (→ generates `$ref`), `true` otherwise (→ inlined)

The extracted result maps to `IRRoute.requestBody`, `IRRoute.querySchema`, or `IRRoute.headerSchema`.

---

### 7.9 Adapters — Typed Response Extractor

**File:** [`src/adapters/hono/typed-extractor.ts`](file:///d:/hono-swagger/mmtq-hono-swagger/src/adapters/hono/typed-extractor.ts)

Searches for `typed(c, schema, data, status?)` calls within a route handler's body. For each:
- Extracts the schema argument (arg index 1) → runs through `extractZodSchema()`
- Extracts the optional status code (arg index 3) — follows variable references if needed
- Defaults status code to `200` if omitted

Multiple `typed()` calls in one handler (e.g., success + error cases) each produce a separate `IRResponse`, allowing the assembler to document multiple response schemas for a single route.

---

### 7.10 CLI Layer

**File:** [`src/cli/index.ts`](file:///d:/hono-swagger/mmtq-hono-swagger/src/cli/index.ts)

Built with **`commander`**. Registers 5 subcommands:

| Command | Description |
|---------|-------------|
| `generate` | One-shot: load config → scan → assemble → write files |
| `watch` | Persistent: initial generate, then watch via `chokidar`, debounce at 250ms |
| `validate` | Scan only, report resolved/unresolved stats; `--ci` flag exits non-zero if threshold exceeded |
| `serve` | Spin up a lightweight static HTTP server for the docs output dir |
| `clean` | Delete the `outputDir` |

#### Watch Mode Details

The `watch` command keeps a single `ts-morph Project` instance alive. On file change:
1. If the file is already in the project → `sourceFile.refreshFromFileSystemSync()`
2. If new file → `project.addSourceFileAtPath(path)`
3. After 250ms debounce → full regeneration pipeline runs

This is significantly faster than re-parsing the entire project from scratch on every change.

---

### 7.11 Helpers (Runtime Package)

**Files:** [`helpers/typed.ts`](file:///d:/hono-swagger/mmtq-hono-swagger/helpers/typed.ts), [`helpers/swagger-ui.ts`](file:///d:/hono-swagger/mmtq-hono-swagger/helpers/swagger-ui.ts)

The helpers are compiled separately (via `tsconfig.helpers.json`) and exported under the `@mmtq/hono-swagger/helpers` subpath export. This ensures they are **zero-weight** in the production bundle — only what the user imports.

#### `typed<T>(c, schema, data, status?)`

```typescript
export const typed = <T extends z.ZodTypeAny>(
  c: Context,
  schema: T,
  data: z.infer<T>,
  status: number = 200
) => c.json(data, status as any)
```

At runtime, this is just `c.json(data, status)` — there is **no Zod validation at runtime**. The value of `typed()` is purely:
1. **Compile-time type safety**: TypeScript enforces that `data` satisfies `z.infer<T>`.
2. **Static analysis marker**: The extractor recognizes `typed()` calls as response declarations.

#### `swaggerUI({ url })`

Returns a Hono middleware that serves an HTML page loading Swagger UI from CDN, pointing at the specified OpenAPI JSON URL. Zero-dependency: the HTML/JS for Swagger UI is loaded from `unpkg.com`.

---

### 7.12 Output Writers

**Files in:** [`src/core/output/`](file:///d:/hono-swagger/mmtq-hono-swagger/src/core/output/)

| File | Behavior |
|------|----------|
| `json-writer.ts` | `JSON.stringify(doc, null, 2)` → `{outputDir}/openapi.json` |
| `yaml-writer.ts` | `js-yaml.dump(doc)` → `{outputDir}/openapi.yaml` |
| `swagger-ui.ts` | Writes a static `index.html` with Swagger UI CDN links |

All writers create the output directory if it doesn't exist (`mkdirSync({ recursive: true })`).

---

## 8. End-to-End Data Flow

Here is a concrete trace of what happens when you run `npx hono-swagger generate`:

```
1. CLI (generate.ts)
   └─ loadConfig()
      ├─ jiti loads openapi.config.ts
      └─ ConfigSchema.parse() → Config { include, exclude, outputDir, ... }

2. CLI
   └─ new Project()
      └─ project.addSourceFilesAtPaths([...include, ...exclude.map(negate)])

3. runScanner(project)
   └─ extractRoutes(project)
      └─ For each SourceFile:
         └─ forEachDescendant(node):
            └─ if CallExpression → processCallExpression()
               ├─ Resolve appId (symbol → declaration position)
               ├─ Extract HTTP method name
               ├─ Extract path (string | variable | template literal)
               ├─ extractJSDocHints() → { summary, tags, ... }
               ├─ For each arg after path:
               │   ├─ if zValidator() → extractValidator() → IRSchema
               │   └─ if arrow function → extractTypedResponse() → IRResponse[]
               └─ push IRRoute to result.resolved
      
      └─ Mount Resolution:
         ├─ Build routeMap { appId → IRRoute[] }
         ├─ iterative loop: expand mounted sub-router paths
         └─ exclude routes whose appId is a mounted sub-router

4. assembleOpenAPI(routes, config)
   └─ For each IRRoute:
      ├─ Build OperationObject
      ├─ Build parameters[] from pathParams + querySchema + headerSchema
      ├─ Build requestBody from requestBody IRSchema
      ├─ For each IRResponse → build ResponseObject
      │   └─ resolveSchema() → inline or $ref in components/schemas
      └─ Auto-inject 400 response if validated inputs present
   └─ Return OpenAPIV3.Document

5. writeJson() / writeYaml() / writeSwaggerUi()
   └─ Write to outputDir
```

---

## 9. Key Engineering Decisions

### Decision 1: Why `ts-morph` over raw TypeScript Compiler API?

The raw `tsc` API is verbose, low-level, and poorly documented. `ts-morph` provides a clean OOP wrapper with:
- Fluent traversal (`node.getDescendantsOfKind()`)
- Automatic `TypeChecker` integration
- Type-safe node guards (`Node.isIdentifier()`, etc.)

### Decision 2: Why build a custom Zod extractor instead of using `zod-to-json-schema`?

`zod-to-json-schema` operates **at runtime** on live Zod schema objects. Since this tool operates at build time on the AST (never executing user code), a custom AST-to-JSON-Schema converter is required. The custom extractor handles the most common subset of the Zod API surface, covering ~95% of real-world usage.

### Decision 3: Why `appId` instead of variable name for tracking Hono instances?

Variable names are not unique across files. A symbol's declaration position (`filePath#startOffset`) is a stable, unique identifier per Hono app instance, enabling correct multi-file, multi-router resolution.

### Decision 4: Why keep `typed()` as a no-op at runtime?

Performing Zod validation in `typed()` at runtime would be redundant — `zValidator()` middleware already validates incoming data. For responses, validating against the schema would add CPU overhead in the hot path for no user-visible benefit (errors in response schemas are caught at compile time via TypeScript generics). The compile-time constraint is sufficient.

### Decision 5: Why `jiti` for config loading?

Alternatives considered:
- Require JS config only → poor DX (no TypeScript types in config)
- `tsx` / `ts-node` → requires the user to have them installed, or bundling them
- `esbuild` in-process → heavier dependency

`jiti` is specifically designed for this use case: lightweight, fast, no separate process, no `tsconfig` requirements. It compiles TypeScript on-the-fly using Babel-compatible transforms.

### Decision 6: Why a separate `helpers/` build?

The helpers package (`typed`, `swaggerUI`) needs to be imported by user **production** code. Bundling them into the same output as the CLI and AST parsing engine would force users to ship `ts-morph` and `typescript` as production dependencies. Separate compilation paths (two `tsconfig` files, two exports in `package.json`) keep the runtime footprint minimal.

---

## 10. API Surface & Configuration Reference

### `openapi.config.ts` Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `info.title` | `string` | required | API title in OpenAPI spec |
| `info.version` | `string` | required | API version |
| `info.description` | `string?` | — | API description |
| `servers` | `{ url, description? }[]?` | — | Server URLs |
| `include` | `string[]` | `['src/**/*.ts']` | Glob patterns to scan |
| `exclude` | `string[]` | `[]` | Glob patterns to exclude |
| `outputDir` | `string` | `'./docs'` | Where to write files |
| `formats` | `('json'\|'yaml')[]` | `['json','yaml']` | Output formats |
| `swaggerUi` | `boolean` | `true` | Whether to generate HTML UI |
| `securitySchemes` | `Record<string, any>?` | — | OpenAPI security scheme definitions |
| `unresolvedThreshold` | `number (0-100)` | `0` | CI failure threshold (% unresolved) |

### CLI Commands

```bash
npx hono-swagger generate           # Generate docs
npx hono-swagger watch              # Watch mode
npx hono-swagger validate           # Report route resolution stats
npx hono-swagger validate --ci      # CI mode (exit non-zero on threshold breach)
npx hono-swagger serve              # Serve docs on localhost:8080
npx hono-swagger serve --port 3001  # Custom port
npx hono-swagger clean              # Delete outputDir
```

### `typed()` Signature

```typescript
import { typed } from '@mmtq/hono-swagger/helpers';

typed(c: Context, schema: ZodType, data: z.infer<typeof schema>, status?: number): Response
```

### `swaggerUI()` Signature

```typescript
import { swaggerUI } from '@mmtq/hono-swagger/helpers';

swaggerUI(options: { url: string }): MiddlewareHandler
```

### Supported JSDoc Tags

```typescript
/**
 * @summary Short operation summary
 * @description Longer description of what the endpoint does
 * @tags Users, Auth
 * @security [{"BearerAuth": []}]
 * @deprecated
 * @openapi-ignore
 * @openapi-override {"x-custom": "value"}
 */
app.get('/route', handler);
```

---

## 11. Testing Strategy

**Framework:** Vitest

**Current Coverage:** Unit tests for the Zod Extractor module.

### `tests/zod-extractor.test.ts`

Tests the core schema extraction logic in isolation:

1. **Simple object extraction** — verifies `z.object({ name: z.string(), age: z.number() })` → correct JSON Schema with `required` array.
2. **Nested objects + arrays** — verifies `z.array(z.string())`, nested `z.object()`, and that `.optional()` removes the field from `required`.

The tests use `ts-morph`'s `Project.createSourceFile()` to create in-memory TypeScript ASTs, making them fast (no file I/O) and reproducible.

### Integration Test Strategy (Manual)

The `example/` directory serves as a living integration test:
```bash
npx hono-swagger generate   # Should produce example/docs/openapi.json
node example/server.ts      # Start server → navigate to /docs
```

The example app exercises: path params, query params, JSON body, form body, sub-router mounting, named schemas, anonymous schemas, JSDoc tags, `@openapi-override`, and `@openapi-ignore`.

---

## 12. Build & Publishing Pipeline

### Build Commands

```bash
# Build main CLI + core (src/ → dist/)
tsc -p tsconfig.json

# Build runtime helpers (helpers/ → dist/helpers/)
tsc -p tsconfig.helpers.json

# Combined
npm run build
```

### Package Exports

```json
{
  "main": "dist/index.js",
  "bin": { "hono-swagger": "./dist/cli/index.js" },
  "exports": {
    ".": { "import": "./dist/index.js", "types": "./dist/index.d.ts" },
    "./helpers": { "import": "./dist/helpers/index.js", "types": "./dist/helpers/index.d.ts" }
  }
}
```

The `bin` field registers the `hono-swagger` command when the package is installed. The `exports` field enables the `/helpers` subpath import while keeping the main package slim.

### Pre-built Artifact

The repository contains `mmtq-hono-swagger-1.0.0.tgz` — a local package tarball for testing installation via `npm install ./mmtq-hono-swagger-1.0.0.tgz`.

---

## 13. Known Limitations & Future Work

| Limitation | Description |
|-----------|-------------|
| **Dynamic paths** | Paths computed at runtime (`app.get(buildPath(v))`) cannot be resolved. They are listed as unresolved by `generate` / `validate`. Constants, `as const` objects, enums and template literals of constants **are** resolved. |
| **`app.all()`** | Not documented (it matches every method). Use `app.on([...methods], path)` to document it. |
| **`app.mount()`** | Non-Hono apps cannot be analyzed; reported as unresolved. |
| **Cross-file middleware ordering** | Middleware registered in a different file than the route is assumed to apply. |
| **Inline anonymous auth middleware** | Cannot be mapped by name. Use the global `security` + `@public`, or give the middleware a name and map it in `securityMiddleware`. |
| **Response schemas from `c.json()`** | Inferred from TypeScript types; for named `$ref` components use `typed()`. |
| **OpenAPI version** | The output is OpenAPI 3.0.3 (`nullable: true`, no `prefixItems`). |
| **Express/Fastify support** | Only Hono is supported. |

> Note: sections 7–9 describe the original design. The extractor has since been reworked: see `src/core/ast-utils.ts` (symbol resolution and static evaluation), `src/core/security.ts`, `src/core/type-to-schema.ts`, `src/adapters/hono/handler-analyzer.ts` and `src/core/pipeline.ts`. `envelope-matcher.ts` was removed; schema factories are resolved generically by the Zod extractor.

---

## 14. Interview Q&A Reference

### "What is this project and what problem does it solve?"

> This is a build-time CLI tool that reads a Hono + Zod TypeScript codebase using the TypeScript Compiler API and automatically generates an OpenAPI 3 specification. The problem it solves is documentation drift — when teams maintain separate OpenAPI YAML files, they always fall out of sync with the actual implementation. Our tool derives the spec from the code directly, so documentation is always accurate by construction.

### "How does it work under the hood — walk me through the pipeline."

> The pipeline has five stages: (1) Config loading using `jiti` to execute TypeScript config files directly. (2) Project loading using `ts-morph` to parse all TypeScript source files into an AST. (3) Route extraction by walking all `CallExpression` nodes to find `app.get()`, `app.post()` etc., resolving Zod schemas for validators and responses, and collecting JSDoc metadata. (4) OpenAPI assembly: converting the extracted Intermediate Representation into a valid OpenAPIV3 document object, handling schema de-duplication via `$ref`. (5) Output writing to JSON, YAML, and/or a static HTML Swagger UI.

### "Why no runtime overhead?"

> Because we never import or execute the user's code. We only read their TypeScript files as text, parse them into an Abstract Syntax Tree, and analyze the tree statically. The `typed()` helper, which exists in the user's production code, is literally just `c.json(data, status)` at runtime — no Zod parsing, no reflection, no metadata. The intelligence is entirely at build time.

### "How do you handle sub-router mounting?"

> When we encounter `app.route('/prefix', subRouter)`, we record a `Mount` record containing the prefix and both app identifiers (parent and mounted). After collecting all routes, we run an iterative fixpoint algorithm: for each mount, we copy all routes from the sub-router, prepend the prefix, and add them to the parent's route set. We repeat until no new routes are added (up to 10 iterations to handle deeply nested mounts). Finally, we exclude sub-routers that have been mounted somewhere — only their prefixed copies in the parent appear in the final output.

### "How does the Zod extractor work?"

> It's a recursive AST visitor that reads Zod API call chains. For a node like `z.object({ name: z.string().email() })`, it sees a `CallExpression` with method name `object`, recursively processes each property, recognizes `z.string()` as `{ type: 'string' }`, then sees `.email()` as a chained method that sets `{ format: 'email' }`. For named schema references like `ProductSchema`, it follows the TypeScript symbol to find the variable declaration and recursively extracts from there. This enables cross-file schema reuse.

### "What's the architecture pattern?"

> It follows a layered pipeline pattern with a clean Intermediate Representation separating concerns. The Adapter layer is framework-specific (Hono), the Core layer is framework-agnostic (IR types, Zod extractor, assembler), and the CLI layer orchestrates everything. This means adding support for a new framework like Express would only require writing a new adapter — the core logic remains unchanged.

### "How do you handle schema naming and `$ref` generation?"

> If a Zod schema is assigned to a named variable (`export const UserSchema = z.object(...)`), and that variable identifier is passed to `typed()` or `zValidator()`, we mark the schema as non-anonymous and use the variable name as the `$ref` key in `components/schemas`. If two routes use different schemas that happen to have the same variable name, we detect the collision via `JSON.stringify` comparison: identical schemas share the same `$ref`, while different schemas get a numeric suffix (`UserSchema_2`).

### "What testing approach did you use?"

> I used Vitest for unit tests with `ts-morph`'s in-memory `createSourceFile()` API to create isolated TypeScript ASTs without file I/O. This makes tests fast and deterministic. The example application serves as an integration test — running `generate` against it and comparing the output covers the full pipeline. For CI, the `validate --ci` command can fail the build if too many routes are dynamically unresolvable.

### "What are the biggest limitations?"

> The main limitation is dynamic paths and schemas. If a route path is built at runtime from a function call, we can't statically resolve it. Same for schemas imported from third-party libraries — we can't follow symbols into `node_modules`. We document these as `unresolved` and surface them in the `validate` command. The Zod coverage is also not exhaustive — `z.discriminatedUnion`, `z.intersection`, and `z.record` aren't currently supported, though they could be added.
