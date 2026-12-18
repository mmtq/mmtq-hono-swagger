import * as fs from 'fs';
import * as path from 'path';
import { writeAtomic } from './json-writer';

export interface SwaggerUiPageOptions {
  title?: string;
  /** Base URL of swagger-ui-dist */
  cdn?: string;
  persistAuthorization?: boolean;
  withCredentials?: boolean;
  options?: Record<string, unknown>;
  /** Definition selector entries (yours first). When set, Swagger UI shows a dropdown instead of a single spec. */
  urls?: { name: string; url: string }[];
  /** Entry of `urls` selected on load. */
  primaryName?: string;
}

export const DEFAULT_SWAGGER_UI_CDN = 'https://unpkg.com/swagger-ui-dist@5.17.14';

/** Serializes a value for embedding inside a <script> tag. */
function toScriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

export function renderSwaggerUiHtml(specUrl: string, options: SwaggerUiPageOptions = {}): string {
  const cdn = (options.cdn ?? DEFAULT_SWAGGER_UI_CDN).replace(/\/+$/, '');
  const selector = Boolean(options.urls?.length);
  const config = {
    ...(selector
      ? { urls: options.urls, 'urls.primaryName': options.primaryName ?? options.urls![0].name }
      : { url: specUrl }),
    dom_id: '#swagger-ui',
    deepLinking: true,
    persistAuthorization: options.persistAuthorization ?? false,
    withCredentials: options.withCredentials ?? false,
    ...(options.options ?? {})
  };
  const title = escapeHtml(options.title ?? 'API Reference');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="description" content="${title}" />
  <title>${title}</title>
  <link rel="stylesheet" href="${escapeHtml(cdn)}/swagger-ui.css" />
</head>
<body>
<div id="swagger-ui"></div>
<script src="${escapeHtml(cdn)}/swagger-ui-bundle.js" crossorigin></script>${selector ? `
<script src="${escapeHtml(cdn)}/swagger-ui-standalone-preset.js" crossorigin></script>` : ''}
<script>
  window.onload = function () {
    window.ui = SwaggerUIBundle(${selector ? `Object.assign(${toScriptJson(config)}, { presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset], layout: 'StandaloneLayout' })` : toScriptJson(config)});
  };
</script>
</body>
</html>
`;
}

export function writeSwaggerUi(outputDir: string, specUrl: string = 'openapi.json', options: SwaggerUiPageOptions = {}): string {
  const outputPath = path.join(outputDir, 'index.html');
  fs.mkdirSync(outputDir, { recursive: true });
  writeAtomic(outputPath, renderSwaggerUiHtml(specUrl, options));
  return outputPath;
}
