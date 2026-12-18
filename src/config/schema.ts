import { z } from 'zod';

const description = z.string().optional();

const SecuritySchemeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('http'), scheme: z.string(), bearerFormat: z.string().optional(), description }).passthrough(),
  z.object({ type: z.literal('apiKey'), in: z.enum(['header', 'query', 'cookie']), name: z.string().min(1), description }).passthrough(),
  z.object({ type: z.literal('oauth2'), flows: z.record(z.string(), z.any()), description }).passthrough(),
  z.object({ type: z.literal('openIdConnect'), openIdConnectUrl: z.string(), description }).passthrough()
]);

const SecurityRequirementSchema = z.record(z.string(), z.array(z.string()));

const SecurityMappingSchema = z.union([z.string(), z.array(z.string()), z.array(SecurityRequirementSchema)]);

const ExtraSpecSchema = z.object({
  /** Name shown in the Swagger UI definition selector. */
  name: z.string().min(1),
  /** URL of an OpenAPI document (absolute, or relative to the page), e.g. `/api/auth/open-api/generate-schema`. */
  url: z.string().min(1).optional(),
  /** A local OpenAPI document (relative to the config file), copied next to the generated docs. */
  file: z.string().min(1).optional()
}).refine(spec => Boolean(spec.url) !== Boolean(spec.file), { message: 'set exactly one of `url` or `file`' });

const SwaggerUiSchema = z.object({
  /** Write the Swagger UI page (`index.html`). Default true. Same as `swaggerUi: false` when false. */
  enabled: z.boolean().optional(),
  /**
   * Other OpenAPI documents to offer in the definition selector next to yours, e.g. better-auth's endpoints:
   * `[{ name: 'Better Auth', file: 'auth.openapi.json' }]`.
   */
  specs: z.array(ExtraSpecSchema).optional(),
  /** Name of your own API in the selector. Defaults to info.title */
  primaryName: z.string().optional(),
  /** Page title. Defaults to info.title */
  title: z.string().optional(),
  /** Base URL of swagger-ui-dist (self-host it for strict CSP / offline use). */
  cdn: z.string().optional(),
  /** Keep the entered credentials across page reloads (stored in localStorage). Default false. */
  persistAuthorization: z.boolean().optional(),
  /** Send cookies on cross-origin "Try it out" requests (needs CORS with credentials on the API). Default false. */
  withCredentials: z.boolean().optional(),
  /** Any other SwaggerUIBundle option (must be JSON-serializable). */
  options: z.record(z.string(), z.any()).optional()
});

export const ConfigSchema = z.object({
  info: z.object({
    title: z.string(),
    version: z.string(),
    description: z.string().optional(),
    termsOfService: z.string().optional(),
    contact: z.object({ name: z.string().optional(), url: z.string().optional(), email: z.string().optional() }).optional(),
    license: z.object({ name: z.string(), url: z.string().optional() }).optional()
  }).passthrough(),
  servers: z.array(z.object({
    url: z.string(),
    description: z.string().optional(),
    variables: z.record(z.string(), z.any()).optional()
  })).optional(),
  outputDir: z.string().default('./docs'),
  formats: z.array(z.enum(['json', 'yaml'])).min(1).default(['json', 'yaml']),
  /**
   * Entry file(s) of the app, e.g. `src/index.ts`. Imports are followed from here and only the apps it serves
   * are documented. Default: detected by convention (package.json `module`/`main` .ts file, then
   * src/{index,app,server,main}.ts, then the same names in the project root).
   */
  entry: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  /**
   * Scan every file matching these globs instead of following imports from an entry (needed for file-based
   * routing such as HonoX). Ignored when `entry` is set.
   */
  include: z.array(z.string()).min(1).optional(),
  /** Files that are never scanned (also not followed from the entry). */
  exclude: z.array(z.string()).default([]),
  /** Path to the tsconfig.json used to resolve imports and path aliases. Defaults to <config dir>/tsconfig.json when it exists. */
  tsconfig: z.string().optional(),

  // ----- Security -----
  /** OpenAPI security schemes. See `securityPresets` for bearer / cookie / API key / better-auth helpers. */
  securitySchemes: z.record(z.string(), SecuritySchemeSchema).optional(),
  /** Security required by every operation unless overridden (`@public`, `@security ...`, or middleware). */
  security: z.array(SecurityRequirementSchema).optional(),
  /** Map auth middleware names to security schemes, e.g. `{ requireAuth: 'BearerAuth', requireSession: 'Session' }`. */
  securityMiddleware: z.record(z.string(), SecurityMappingSchema).optional(),
  /** Detect hono/bearer-auth, hono/jwt, hono/jwk and hono/basic-auth middleware automatically. Default true. */
  autoDetectAuth: z.boolean().default(true),
  /** Add a 401 response to operations that require authentication. Default true. */
  documentUnauthorized: z.boolean().default(true),

  // ----- Extraction -----
  /** Extra function names that behave like `zValidator(target, schema)` (custom validation wrappers). */
  validators: z.array(z.string()).default([]),
  /** Document plain `c.json(data, status)` responses using their TypeScript types. Default true. */
  inferResponses: z.boolean().default(true),
  /** Body of the automatic 400 response on validated routes; `false` disables it. */
  validationErrorResponse: z.union([z.literal(false), z.record(z.string(), z.any())]).optional(),

  tags: z.array(z.object({
    name: z.string(),
    description: z.string().optional(),
    externalDocs: z.object({ url: z.string(), description: z.string().optional() }).optional()
  })).optional(),
  externalDocs: z.object({ url: z.string(), description: z.string().optional() }).optional(),

  /** @deprecated Has no effect; schema factories like `paginated(Item)` are now resolved automatically. */
  responseWrappers: z.record(z.string(), z.string()).optional(),
  unresolvedThreshold: z.number().min(0).max(100).default(0),
  swaggerUi: z.union([z.boolean(), SwaggerUiSchema]).default(true),
  /**
   * Write the OpenAPI documents (`openapi.json`, `swagger.yaml`). Default true. With `enabled: false` nothing is
   * written (the UI page is skipped too, it would have no document to show). The build-time counterpart of the
   * runtime `enabled` option of the `apiDocs()` and `swaggerUI()` helpers.
   */
  apiDocs: z.object({ enabled: z.boolean().default(true) }).prefault({})
});

export type Config = z.output<typeof ConfigSchema>;
export type UserConfig = z.input<typeof ConfigSchema>;
export type SwaggerUiConfig = z.output<typeof SwaggerUiSchema>;
export type ExtraSpec = z.output<typeof ExtraSpecSchema>;

/** Identity helper that gives type checking and autocompletion in openapi.config.ts */
export function defineConfig(config: UserConfig): UserConfig {
  return config;
}
