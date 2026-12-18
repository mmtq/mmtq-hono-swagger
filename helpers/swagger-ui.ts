import type { Context } from 'hono';

export interface SwaggerUIOptions {
  /** URL of the OpenAPI document, e.g. '/docs/openapi.json' */
  url: string;
  /** Page title */
  title?: string;
  /** Base URL of swagger-ui-dist. Self-host it if you use a strict Content-Security-Policy. */
  cdn?: string;
  /** Keep entered credentials (bearer token, API key) across reloads. Stored in localStorage. Default false. */
  persistAuthorization?: boolean;
  /**
   * Send cookies with "Try it out" requests to another origin (cookie sessions such as better-auth when the
   * API is on a different origin than the docs). Requires CORS with `credentials: true` and an explicit origin.
   * Same-origin requests always include cookies. Default false.
   */
  withCredentials?: boolean;
  /** Extra SwaggerUIBundle options (must be JSON-serializable). */
  config?: Record<string, unknown>;
}

const DEFAULT_CDN = 'https://unpkg.com/swagger-ui-dist@5.17.14';

function toScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

export function renderSwaggerUI(options: SwaggerUIOptions): string {
  const cdn = escapeHtml((options.cdn ?? DEFAULT_CDN).replace(/\/+$/, ''));
  const title = escapeHtml(options.title ?? 'API Reference');
  const config = {
    url: options.url,
    dom_id: '#swagger-ui',
    deepLinking: true,
    persistAuthorization: options.persistAuthorization ?? false,
    withCredentials: options.withCredentials ?? false,
    ...(options.config ?? {})
  };
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="description" content="${title}" />
  <title>${title}</title>
  <link rel="stylesheet" href="${cdn}/swagger-ui.css" />
</head>
<body>
<div id="swagger-ui"></div>
<script src="${cdn}/swagger-ui-bundle.js" crossorigin></script>
<script>
  window.onload = function () {
    window.ui = SwaggerUIBundle(${toScriptJson(config)});
  };
</script>
</body>
</html>`;
}

/**
 * Hono handler that serves Swagger UI.
 *
 * @example
 * app.get('/docs', swaggerUI({ url: '/docs/openapi.json' }))
 */
export const swaggerUI = (options: SwaggerUIOptions) => {
  const html = renderSwaggerUI(options);
  return (c: Context) => c.html(html);
};
