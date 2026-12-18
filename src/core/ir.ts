import type { OpenAPIV3 } from 'openapi-types';

export type SecurityRequirement = OpenAPIV3.SecurityRequirementObject;

export interface IRRoute {
  appId?: string;
  method: string;
  /** OpenAPI-style path, e.g. `/users/{id}` */
  path: string;
  pathParams: string[];
  /** Extra info about path params (regex constraints from Hono's `:id{[0-9]+}` syntax). */
  pathParamPatterns?: Record<string, string>;
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  /**
   * `undefined` = inherit the document-level security,
   * `[]` = explicitly public,
   * otherwise the requirements for this operation.
   */
  security?: SecurityRequirement[];
  deprecated?: boolean;
  requestBody?: IRSchema;
  requestBodyType?: 'json' | 'form';
  querySchema?: IRSchema;
  headerSchema?: IRSchema;
  paramSchema?: IRSchema;
  cookieSchema?: IRSchema;
  responses: IRResponse[];
  /** What the app's `onError` answers for a 401 (the body of the automatic 401 on protected operations). */
  unauthorized?: IRResponse[];
  /** A validator hook answers failed validation itself, so no generic 400 is added. */
  validationHandled?: boolean;
  sourceFile: string;
  sourceLine: number;
  openapiOverride?: any;
}

export interface IRSchema {
  name?: string; // If undefined, it's an anonymous schema
  jsonSchema: any;
  zodExpression?: string; // Optional, useful for debugging
  isAnonymous: boolean;
}

export interface IRResponse {
  statusCode: number | string;
  schema?: IRSchema;
  description?: string;
  /** Defaults to application/json when a schema is present. */
  contentType?: string;
  /** Where this response came from: an explicit typed() call, an inferred c.json(), a JSDoc tag, ... */
  source?: 'typed' | 'inferred' | 'jsdoc';
}

export interface Diagnostic {
  level: 'warning' | 'info';
  message: string;
  sourceFile?: string;
  sourceLine?: number;
}

export interface ValidationResult {
  resolved: IRRoute[];
  flagged: FlaggedRoute[];
  unresolved: UnresolvedRoute[];
  /** Named schemas collected while extracting (referenced via `#/components/schemas/<name>`). */
  components?: Record<string, any>;
  /** Security schemes synthesized from auto-detected auth middleware (e.g. hono/bearer-auth). */
  detectedSecuritySchemes?: Record<string, any>;
  /** Non-fatal problems found while scanning (unsupported Zod methods, unknown security schemes, ...). */
  diagnostics?: Diagnostic[];
  /** Entry mode only: how many apps the entry files serve (0 = no app found in the entry). */
  servedApps?: number;
  /** Entry mode only: operations in routers that are never mounted into the served app, so they are left out. */
  droppedOperations?: number;
}

export interface FlaggedRoute {
  route: IRRoute;
  reason: string;
}

export interface UnresolvedRoute {
  method: string;
  path: string;
  sourceFile: string;
  sourceLine: number;
  reason: string;
}
