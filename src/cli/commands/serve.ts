import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { loadConfig } from '../../config/loader';
import type { GlobalOptions } from '../report';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.yaml': 'application/yaml; charset=utf-8',
  '.yml': 'application/yaml; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

export interface ServeCommandOptions extends GlobalOptions {
  port?: string;
  host?: string;
}

export async function serveAction(options: ServeCommandOptions = {}) {
  const config = await loadConfig(process.cwd(), options.config);
  const port = Number(options.port ?? '8080');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${options.port}`);
  const host = options.host ?? '127.0.0.1';
  const serveDir = path.resolve(config.rootDir, config.outputDir);
  if (!fs.existsSync(serveDir)) throw new Error(`${serveDir} does not exist. Run \`hono-swagger generate\` first.`);

  const server = createStaticServer(serveDir);
  server.on('error', err => {
    console.error(`Could not start server: ${err.message}`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    console.log(`Swagger UI is being served at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  });
}

/** Minimal static file server confined to `serveDir`. */
export function createStaticServer(serveDir: string): http.Server {
  return http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.statusCode = 405;
      res.end('Method Not Allowed');
      return;
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
    } catch {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }
    if (pathname.endsWith('/')) pathname += 'index.html';

    const filePath = path.resolve(serveDir, `.${pathname}`);
    const relative = path.relative(serveDir, filePath);
    if (relative.startsWith('..') || path.isAbsolute(relative) || pathname.includes('\0')) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }
      res.setHeader('Content-Type', CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  });
}
