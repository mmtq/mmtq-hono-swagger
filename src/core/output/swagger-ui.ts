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

/** Adds a "Copy JSON" button to every operation: copies `{ "<path>": { "<method>": <operation> } }` with $refs resolved. */
const COPY_JSON_STYLE = '.hs-copy-json{margin-left:8px;padding:2px 10px;font:600 12px sans-serif;color:inherit;background:transparent;border:1px solid currentColor;border-radius:4px;cursor:pointer;opacity:.75}.hs-copy-json:hover{opacity:1}';

const COPY_JSON_SCRIPT = `(function () {
    var root = document.getElementById('swagger-ui');
    function operationJson(path, method) {
      var ui = window.ui, s = ui && ui.specSelectors, a = ui && ui.specActions;
      if (!s) return Promise.resolve(null);
      var at = ['paths', path, method];
      function read(resolved) {
        var op = resolved ? (s.specResolvedSubtree && s.specResolvedSubtree(at)) : (s.specJson && s.specJson().getIn(at));
        if (!op) return null;
        var out = {}; out[path] = {}; out[path][method] = op.toJS ? op.toJS() : op;
        return JSON.stringify(out, function (k, v) { return k === '$$ref' ? undefined : v; }, 2);
      }
      if (a && a.requestResolvedSubtree) a.requestResolvedSubtree(at);
      return new Promise(function (resolve) {
        var tries = 0;
        (function poll() {
          var text = read(true);
          if (text || ++tries > 20) return resolve(text || read(false));
          setTimeout(poll, 50);
        })();
      });
    }
    function copy(text) {
      if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
      return new Promise(function (resolve, reject) {
        var ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy') ? resolve() : reject(); } catch (e) { reject(e); } finally { document.body.removeChild(ta); }
      });
    }
    function decorate() {
      var rows = root.querySelectorAll('.opblock-summary');
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        if (row.querySelector('.hs-copy-json')) continue;
        var p = row.querySelector('.opblock-summary-path');
        var m = row.querySelector('.opblock-summary-method');
        if (!p || !m) continue;
        var btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'hs-copy-json'; btn.textContent = 'Copy JSON';
        btn.title = 'Copy this operation as OpenAPI JSON';
        btn.addEventListener('click', (function (path, method, b) { return function (e) {
          e.stopPropagation();
          var done = function (label) { b.textContent = label; setTimeout(function () { b.textContent = 'Copy JSON'; }, 1500); };
          operationJson(path, method).then(function (text) {
            if (!text) return done('Unavailable');
            return copy(text).then(function () { done('Copied'); }, function () { done('Copy failed'); });
          });
        }; })(p.getAttribute('data-path') || p.textContent.trim(), m.textContent.trim().toLowerCase(), btn));
        row.appendChild(btn);
      }
    }
    new MutationObserver(decorate).observe(root, { childList: true, subtree: true });
    decorate();
  })();`;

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
  <style>${COPY_JSON_STYLE}</style>
</head>
<body>
<div id="swagger-ui"></div>
<script src="${escapeHtml(cdn)}/swagger-ui-bundle.js" crossorigin></script>${selector ? `
<script src="${escapeHtml(cdn)}/swagger-ui-standalone-preset.js" crossorigin></script>` : ''}
<script>
  window.onload = function () {
    window.ui = SwaggerUIBundle(${selector ? `Object.assign(${toScriptJson(config)}, { presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset], layout: 'StandaloneLayout' })` : toScriptJson(config)});
    ${COPY_JSON_SCRIPT}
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
