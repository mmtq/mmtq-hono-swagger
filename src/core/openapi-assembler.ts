import type { OpenAPIV3 } from 'openapi-types';
import { eitherSchema } from './nullable';
import type { Diagnostic, IRFormBody, IRFormField, IRResponse, IRRoute, IRSchema, SecurityRequirement } from './ir';
import { contentTypeSchema } from './content-type';
import { deepMerge } from './jsdoc-parser';

export interface AssembleConfig {
  info: OpenAPIV3.InfoObject;
  servers?: OpenAPIV3.ServerObject[];
  securitySchemes?: Record<string, any>;
  /** Document-wide default security (operations inherit it unless they override it). */
  security?: SecurityRequirement[];
  tags?: OpenAPIV3.TagObject[];
  externalDocs?: OpenAPIV3.ExternalDocumentationObject;
  /** Schema of the 400 response added to validated routes, or false to disable. */
  validationErrorResponse?: false | Record<string, any>;
  /** Add a 401 response to operations that require authentication. Default true. */
  documentUnauthorized?: boolean;
  /** Major version of the project's `zod` (3 or 4): Zod 4 serializes a ZodError as `{ name, message }`, Zod 3 adds `issues`. */
  zodMajor?: number;
}

export interface AssembleExtras {
  /** Named schemas collected by the extractor */
  components?: Record<string, any>;
  /** Security schemes synthesized from auto-detected auth middleware */
  detectedSecuritySchemes?: Record<string, any>;
}

const HTTP_STATUS_TEXT: Record<string, string> = {
  '100': 'Continue', '101': 'Switching Protocols',
  '200': 'OK', '201': 'Created', '202': 'Accepted', '203': 'Non-Authoritative Information', '204': 'No Content',
  '205': 'Reset Content', '206': 'Partial Content',
  '301': 'Moved Permanently', '302': 'Found', '303': 'See Other', '304': 'Not Modified', '307': 'Temporary Redirect', '308': 'Permanent Redirect',
  '400': 'Bad Request', '401': 'Unauthorized', '402': 'Payment Required', '403': 'Forbidden', '404': 'Not Found',
  '405': 'Method Not Allowed', '406': 'Not Acceptable', '408': 'Request Timeout', '409': 'Conflict', '410': 'Gone',
  '411': 'Length Required', '412': 'Precondition Failed', '413': 'Payload Too Large', '415': 'Unsupported Media Type',
  '422': 'Unprocessable Entity', '423': 'Locked', '428': 'Precondition Required', '429': 'Too Many Requests',
  '500': 'Internal Server Error', '501': 'Not Implemented', '502': 'Bad Gateway', '503': 'Service Unavailable', '504': 'Gateway Timeout',
  '1XX': 'Informational', '2XX': 'Success', '3XX': 'Redirection', '4XX': 'Client Error', '5XX': 'Server Error', 'DEFAULT': 'Unexpected error'
};

/**
 * Default error body of @hono/zod-validator: `{ success: false, error: ZodError }`.
 * `ZodError` is serialized with `JSON.stringify`: Zod 4 only emits `name` and `message` (a JSON string of the issues).
 */
export const ZOD4_VALIDATION_ERROR_SCHEMA = {
  type: 'object',
  properties: {
    success: { type: 'boolean', enum: [false] },
    error: {
      type: 'object',
      properties: {
        name: { type: 'string', example: 'ZodError' },
        message: { type: 'string', description: 'The issues, as a JSON string' }
      }
    }
  }
};

export const DEFAULT_VALIDATION_ERROR_SCHEMA = {
  type: 'object',
  properties: {
    success: { type: 'boolean', enum: [false] },
    error: {
      type: 'object',
      properties: {
        name: { type: 'string', example: 'ZodError' },
        issues: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              path: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'integer' }] } }
            }
          }
        }
      }
    }
  }
};

/** Headers that OpenAPI ignores as parameters (they are described by security schemes / content types). */
const IGNORED_HEADER_PARAMS = new Set(['authorization', 'content-type', 'accept']);

export function assembleOpenAPI(routes: IRRoute[], config: AssembleConfig, extras: AssembleExtras = {}): OpenAPIV3.Document {
  const doc: OpenAPIV3.Document = {
    openapi: '3.0.3',
    info: config.info,
    paths: {},
    components: {
      schemas: { ...(extras.components ?? {}) }
    }
  };

  if (config.servers && config.servers.length > 0) doc.servers = config.servers;
  if (config.externalDocs) doc.externalDocs = config.externalDocs;

  const securitySchemes = { ...(extras.detectedSecuritySchemes ?? {}), ...(config.securitySchemes ?? {}) };
  if (Object.keys(securitySchemes).length) doc.components!.securitySchemes = securitySchemes;
  if (config.security && config.security.length) doc.security = config.security;

  const operationIds = new Set<string>();
  const usedTags = new Set<string>();

  for (const route of routes) {
    const method = route.method.toLowerCase() as OpenAPIV3.HttpMethods;
    const pathItem: OpenAPIV3.PathItemObject = doc.paths[route.path] || {};
    if (pathItem[method]) continue; // first registration wins (same as Hono)

    const operation: OpenAPIV3.OperationObject = { responses: {} };

    operation.operationId = uniqueOperationId(route.operationId ?? generateOperationId(method, route.path), operationIds);
    if (route.summary) operation.summary = route.summary;
    if (route.description) operation.description = route.description;
    if (route.tags && route.tags.length) {
      operation.tags = route.tags;
      route.tags.forEach(t => usedTags.add(t));
    }
    if (route.deprecated) operation.deprecated = true;
    if (route.security !== undefined) operation.security = route.security;

    // ---------- Parameters ----------
    const parameters: OpenAPIV3.ParameterObject[] = [];
    const paramObject = route.paramSchema ? flattenObject(resolveSchema(route.paramSchema, doc), doc) : undefined;
    for (const name of route.pathParams) {
      const checked = paramObject?.properties[name] ?? route.inferredParameters?.find(p => p.in === 'path' && p.name === name)?.schema;
      let schema: any = checked ? { ...checked } : { type: 'string' };
      const pattern = route.pathParamPatterns?.[name];
      if (pattern && !schema.pattern && (schema.type === 'string' || schema.type === undefined)) {
        // Hono matches the whole segment, while a JSON Schema pattern matches anywhere in the value
        schema = { ...schema, type: 'string', pattern: `^(?:${pattern})$` };
      }
      parameters.push(withDescription({ name, in: 'path', required: true, schema }));
    }

    const appendParameters = (irSchema: IRSchema | undefined, location: 'query' | 'header' | 'cookie') => {
      if (!irSchema) return;
      const obj = flattenObject(resolveSchema(irSchema, doc), doc);
      if (!obj) return;
      for (const [name, propSchema] of Object.entries(obj.properties)) {
        if (location === 'header' && IGNORED_HEADER_PARAMS.has(name.toLowerCase())) continue;
        const param: OpenAPIV3.ParameterObject = {
          name,
          in: location,
          required: obj.required.includes(name),
          schema: propSchema as any
        };
        parameters.push(withDescription(param));
      }
    };
    appendParameters(route.querySchema, 'query');
    appendParameters(route.headerSchema, 'header');
    appendParameters(route.cookieSchema, 'cookie');
    for (const { in: location, name, required, schema } of route.inferredParameters ?? []) {
      // Header names are case-insensitive
      const same = (other: string) => (location === 'header' ? other.toLowerCase() === name.toLowerCase() : other === name);
      if (location === 'path' || (location === 'header' && IGNORED_HEADER_PARAMS.has(name.toLowerCase()))) continue;
      if (!parameters.some(p => p.in === location && same(p.name))) parameters.push(withDescription({ name, in: location, required, schema }));
    }
    if (parameters.length > 0) operation.parameters = parameters;

    // ---------- Request body ----------
    const requestBody = buildRequestBody(route, doc);
    if (requestBody) operation.requestBody = requestBody;

    // ---------- Responses ----------
    for (const [status, response] of Object.entries(buildResponses(route.responses, doc))) {
      operation.responses[status] = response;
    }
    if (Object.keys(operation.responses).length === 0) {
      operation.responses['200'] = { description: 'OK' };
    }

    const validated = route.requestBody || route.querySchema || route.headerSchema || route.paramSchema || route.cookieSchema;
    if (validated && !route.validationHandled && config.validationErrorResponse !== false) {
      const schema: any = config.validationErrorResponse ?? (config.zodMajor && config.zodMajor >= 4 ? ZOD4_VALIDATION_ERROR_SCHEMA : DEFAULT_VALIDATION_ERROR_SCHEMA);
      const own = operation.responses['400'] as OpenAPIV3.ResponseObject | undefined;
      // A 400 stated by hand (`@response`, `typed()`) is left as written
      if (!own) {
        operation.responses['400'] = { description: 'Bad Request (validation error)', content: { 'application/json': { schema } } };
      } else if (route.responses.every(r => String(r.statusCode) !== '400' || r.source === 'inferred')) {
        addValidationError(own, schema);
      }
    }

    const effectiveSecurity = operation.security ?? doc.security;
    const requiresAuth = !!effectiveSecurity && effectiveSecurity.length > 0 && effectiveSecurity.every(r => Object.keys(r).length > 0);
    if (requiresAuth && config.documentUnauthorized !== false && !operation.responses['401']) {
      // The body is what the app's onError answers for a 401, when that is known
      operation.responses['401'] = (route.unauthorized?.length && buildResponses(route.unauthorized, doc)['401']) || { description: 'Unauthorized' };
    }

    let finalOperation = operation;
    if (route.openapiOverride) finalOperation = deepMerge(operation, route.openapiOverride);

    pathItem[method] = finalOperation;
    doc.paths[route.path] = pathItem;
  }

  if (config.tags && config.tags.length) {
    const declared = new Set(config.tags.map(t => t.name));
    doc.tags = [...config.tags, ...[...usedTags].filter(t => !declared.has(t)).sort().map(name => ({ name }))];
  }

  dedupeComponents(doc);
  // Deep copy: removes `undefined` values and shared object references (which YAML would emit as anchors)
  return JSON.parse(JSON.stringify(doc));
}

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

/** JSDoc (`@body`, `@formFile`) wins, then the validator, then a form the handler reads itself. */
function buildRequestBody(route: IRRoute, doc: OpenAPIV3.Document): OpenAPIV3.RequestBodyObject | undefined {
  const declared = route.declaredBody;
  const validated = route.requestBody ? resolveSchema(route.requestBody, doc) : undefined;
  if (declared) {
    let { schema, contentType } = declared;
    if (!contentType) {
      // Only `@formFile` was given: the files come on top of the fields that are known
      contentType = 'multipart/form-data';
      if (schema === undefined) {
        schema = validated !== undefined && route.requestBodyType === 'form'
          ? validated
          : route.inferredForm && inferredFormSchema(route.inferredForm, doc);
      }
    }
    if (declared.files.length) schema = formSchema(schema === undefined ? [] : [schema], declared.files, doc);
    return {
      ...(declared.description ? { description: declared.description } : {}),
      required: true,
      content: { [contentType]: { schema: schema ?? contentTypeSchema(contentType) } }
    };
  }
  if (validated !== undefined && route.requestBodyType !== 'form') return { required: true, content: { 'application/json': { schema: validated } } };

  if (validated === undefined && route.inferredJson) {
    const { schemas, alternatives, required } = route.inferredJson;
    const body = schemas.length === 1 && !alternatives?.length ? schemas[0] : inferredFormSchema({ schemas, alternatives, fields: [] }, doc);
    return { required, content: { 'application/json': { schema: body } } };
  }

  const schema = validated ?? (route.inferredForm && inferredFormSchema(route.inferredForm, doc));
  if (schema === undefined) return undefined;
  const content: Record<string, OpenAPIV3.MediaTypeObject> = { 'multipart/form-data': { schema } };
  if (!containsBinary(schema, doc)) content['application/x-www-form-urlencoded'] = { schema };
  return { required: true, content };
}

/** The fields of a form the handler reads itself. */
function inferredFormSchema({ schemas, alternatives = [], fields }: IRFormBody, doc: OpenAPIV3.Document): any {
  // A single schema that is not always used is still the only description of the form
  if (!schemas.length && alternatives.length < 2) return formSchema(alternatives, fields, doc);
  return formSchema(alternatives.length ? [...schemas, oneOfForms(alternatives, schemas, doc)] : schemas, fields, doc);
}

/** The fields of forms of which each request sends one: a field is required when all of them require it. */
function oneOfForms(alternatives: any[], always: any[], doc: OpenAPIV3.Document): any {
  const known = always.flatMap(schema => Object.keys(flattenObject(schema, doc)?.properties ?? {}));
  const forms = alternatives.flatMap(schema => flattenObject(schema, doc) ?? []);
  const properties: Record<string, any> = {};
  for (const form of forms) {
    for (const [name, schema] of Object.entries(form.properties)) {
      if (!known.includes(name)) properties[name] = name in properties ? eitherSchema(properties[name], schema) : schema;
    }
  }
  // With a schema that always applies, a single alternative is an addition only some requests have
  const required = forms.length < 2 ? [] : forms[0].required.filter(name => forms.every(form => form.required.includes(name)));
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
}

/** One object with every field, so Swagger UI can show an input for each (it cannot for `allOf`). */
function formSchema(schemas: any[], fields: IRFormField[], doc: OpenAPIV3.Document): any {
  if (schemas.length === 1 && !fields.length) return schemas[0];
  const properties: Record<string, any> = {};
  const required = new Set<string>();
  for (const schema of schemas) {
    const flat = flattenObject(schema, doc);
    Object.assign(properties, flat?.properties);
    flat?.required.forEach(name => required.add(name));
  }
  for (const field of fields) {
    properties[field.name] = field.schema;
    if (field.required) required.add(field.name);
  }
  return {
    type: 'object',
    ...(Object.keys(properties).length ? { properties } : {}),
    ...(required.size ? { required: [...required] } : {})
  };
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

/** The validator answers 400 too, next to the ones the route sends or throws itself. */
function addValidationError(response: OpenAPIV3.ResponseObject, schema: any): void {
  response.description = response.description === HTTP_STATUS_TEXT['400'] ? 'Bad Request' : `${response.description}; Validation error`;
  const content = (response.content ??= {});
  const own = content['application/json']?.schema;
  content['application/json'] = { schema: own ? eitherSchema(own, schema) : schema };
}

const SOURCE_PRIORITY: Record<string, number> = { typed: 3, jsdoc: 2, inferred: 1 };

function buildResponses(responses: IRResponse[], doc: OpenAPIV3.Document): Record<string, OpenAPIV3.ResponseObject> {
  const byStatus = new Map<string, IRResponse[]>();
  for (const r of responses) {
    const status = String(r.statusCode).toUpperCase() === 'DEFAULT' ? 'default' : String(r.statusCode).toUpperCase();
    if (!byStatus.has(status)) byStatus.set(status, []);
    byStatus.get(status)!.push(r);
  }

  const out: Record<string, OpenAPIV3.ResponseObject> = {};
  for (const [status, entries] of byStatus) {
    const withSchema = entries.filter(e => e.schema);
    const best = Math.max(0, ...withSchema.map(e => SOURCE_PRIORITY[e.source ?? 'typed'] ?? 3));
    const chosen = withSchema.filter(e => (SOURCE_PRIORITY[e.source ?? 'typed'] ?? 3) === best);

    // Several causes (two errors thrown with the same status) are all named
    const causes = [...new Set(entries.flatMap(e => (e.description && e.description !== 'Successful response' ? [e.description] : [])))];
    const description =
      entries.find(e => e.source === 'jsdoc' && e.description)?.description ??
      (causes.length ? causes.join('; ') : undefined) ??
      HTTP_STATUS_TEXT[status.toUpperCase()] ??
      'Response';

    const response: OpenAPIV3.ResponseObject = { description };
    if (chosen.length) {
      const byType = new Map<string, any[]>();
      for (const e of chosen) {
        const type = e.contentType ?? 'application/json';
        if (!byType.has(type)) byType.set(type, []);
        const schema = resolveSchema(e.schema!, doc);
        const list = byType.get(type)!;
        if (!list.some(s => JSON.stringify(s) === JSON.stringify(schema))) list.push(schema);
      }
      response.content = {};
      for (const [type, schemas] of byType) {
        response.content[type] = { schema: schemas.length === 1 ? schemas[0] : { anyOf: schemas } };
      }
    }
    out[status] = response;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

/**
 * Returns the schema to embed for an IR schema. Extractor output is already final (inline or `$ref`);
 * IR built by hand with `isAnonymous: false` + `name` is registered as a component (legacy behaviour).
 */
function resolveSchema(irSchema: IRSchema, doc: OpenAPIV3.Document): any {
  const schema = irSchema.jsonSchema ?? {};
  if (irSchema.isAnonymous || !irSchema.name || schema.$ref) return schema;

  const schemas = doc.components!.schemas!;
  const baseName = irSchema.name.replace(/[^A-Za-z0-9._-]/g, '_');
  let finalName = baseName;
  let counter = 2;
  while (schemas[finalName] && JSON.stringify(schemas[finalName]) !== JSON.stringify(schema)) {
    finalName = `${baseName}_${counter++}`;
  }
  if (!schemas[finalName]) schemas[finalName] = schema;
  return { $ref: `#/components/schemas/${finalName}` };
}

function deref(schema: any, doc: OpenAPIV3.Document, depth = 0): any {
  if (depth > 20 || !schema || typeof schema !== 'object') return schema;
  if (typeof schema.$ref === 'string') {
    const name = schema.$ref.replace('#/components/schemas/', '');
    const target = (doc.components?.schemas as any)?.[name];
    return target ? deref(target, doc, depth + 1) : schema;
  }
  return schema;
}

/** Flattens an object schema ($ref / allOf aware) into properties + required, for query/header/path parameters. */
function flattenObject(schema: any, doc: OpenAPIV3.Document, depth = 0): { properties: Record<string, any>; required: string[] } | undefined {
  if (depth > 10) return undefined;
  const resolved = deref(schema, doc);
  if (!resolved || typeof resolved !== 'object') return undefined;
  const properties: Record<string, any> = {};
  const required: string[] = [];
  if (resolved.properties) {
    Object.assign(properties, resolved.properties);
    required.push(...(resolved.required ?? []));
  }
  for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
    if (!Array.isArray(resolved[key])) continue;
    for (const part of resolved[key]) {
      const flat = flattenObject(part, doc, depth + 1);
      if (!flat) continue;
      Object.assign(properties, flat.properties);
      if (key === 'allOf') required.push(...flat.required);
    }
  }
  if (!Object.keys(properties).length && !resolved.properties) return undefined;
  return { properties, required: [...new Set(required)] };
}

function containsBinary(schema: any, doc: OpenAPIV3.Document, depth = 0): boolean {
  if (depth > 10 || !schema || typeof schema !== 'object') return false;
  const resolved = deref(schema, doc);
  if (resolved.format === 'binary') return true;
  return Object.values(resolved).some(v => (typeof v === 'object' ? containsBinary(v, doc, depth + 1) : false));
}

function withDescription(param: OpenAPIV3.ParameterObject): OpenAPIV3.ParameterObject {
  const schema = param.schema as any;
  if (schema && typeof schema.description === 'string' && !param.description) param.description = schema.description;
  if (schema && schema.deprecated === true) param.deprecated = true;
  return param;
}

/** Merges components that differ only by an auto-added `_N` suffix but are structurally identical. */
function dedupeComponents(doc: OpenAPIV3.Document): void {
  const schemas = doc.components?.schemas as Record<string, any> | undefined;
  if (!schemas) return;
  const renames = new Map<string, string>();
  for (const name of Object.keys(schemas)) {
    const match = name.match(/^(.*)_(\d+)$/);
    if (!match) continue;
    const base = match[1];
    if (schemas[base] && JSON.stringify(schemas[base]) === JSON.stringify(schemas[name])) renames.set(name, base);
  }
  if (!renames.size) return;
  for (const name of renames.keys()) delete schemas[name];
  const rewrite = (value: any): any => {
    if (Array.isArray(value)) return value.forEach(rewrite);
    if (!value || typeof value !== 'object') return;
    if (typeof value.$ref === 'string') {
      const name = value.$ref.replace('#/components/schemas/', '');
      const target = renames.get(name);
      if (target) value.$ref = `#/components/schemas/${target}`;
    }
    Object.values(value).forEach(rewrite);
  };
  rewrite(doc.paths);
  rewrite(doc.components);
}

// ---------------------------------------------------------------------------
// Operation IDs
// ---------------------------------------------------------------------------

export function generateOperationId(method: string, path: string): string {
  const parts = path.split('/').filter(Boolean).map(segment => {
    const param = segment.match(/^\{(.+)\}$/);
    if (param) return `By${pascal(param[1])}`;
    if (segment === '*') return 'Wildcard';
    return pascal(segment);
  });
  return `${method.toLowerCase()}${parts.join('') || 'Root'}`;
}

function pascal(text: string): string {
  return text
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(w => w[0].toUpperCase() + w.slice(1))
    .join('');
}

function uniqueOperationId(id: string, used: Set<string>): string {
  let candidate = id;
  let counter = 2;
  while (used.has(candidate)) candidate = `${id}_${counter++}`;
  used.add(candidate);
  return candidate;
}

// ---------------------------------------------------------------------------
// Lint
// ---------------------------------------------------------------------------

/** Sanity checks on the assembled document (things that make Swagger UI or client generators misbehave). */
export function lintDocument(doc: OpenAPIV3.Document): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const schemes = doc.components?.securitySchemes ?? {};
  const checkSecurity = (security: SecurityRequirement[] | undefined, where: string) => {
    for (const requirement of security ?? []) {
      for (const name of Object.keys(requirement)) {
        if (!(name in schemes)) {
          diagnostics.push({ level: 'warning', message: `${where} uses security scheme "${name}" which is not defined in securitySchemes` });
        }
      }
    }
  };
  checkSecurity(doc.security, 'The document');

  const schemaNames = new Set(Object.keys(doc.components?.schemas ?? {}));
  const checkRefs = (value: any, where: string) => {
    if (Array.isArray(value)) return value.forEach(v => checkRefs(v, where));
    if (!value || typeof value !== 'object') return;
    if (typeof value.$ref === 'string' && value.$ref.startsWith('#/components/schemas/')) {
      const name = value.$ref.slice('#/components/schemas/'.length);
      if (!schemaNames.has(name)) diagnostics.push({ level: 'warning', message: `${where} references missing schema "${name}"` });
    }
    Object.values(value).forEach(v => checkRefs(v, where));
  };

  for (const [path, item] of Object.entries(doc.paths)) {
    const templated = [...path.matchAll(/\{([^}]+)\}/g)].map(m => m[1]);
    for (const [method, op] of Object.entries(item ?? {})) {
      if (!op || typeof op !== 'object' || !('responses' in op)) continue;
      const operation = op as OpenAPIV3.OperationObject;
      const where = `${method.toUpperCase()} ${path}`;
      checkSecurity(operation.security, where);
      if (operation.responses?.['401'] && operation.security === undefined && !doc.security?.length) {
        diagnostics.push({ level: 'info', message: `${where} can answer 401 but has no security requirement: add @security <scheme>, or @public if it is meant to be open` });
      }
      const declared = (operation.parameters ?? []).filter((p: any) => p.in === 'path').map((p: any) => p.name);
      for (const name of templated) {
        if (!declared.includes(name)) diagnostics.push({ level: 'warning', message: `${where}: path parameter "${name}" is not declared` });
      }
      checkRefs(operation, where);
    }
  }
  checkRefs(doc.components?.schemas, 'components.schemas');
  return diagnostics;
}
