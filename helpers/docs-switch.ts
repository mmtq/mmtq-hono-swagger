/**
 * Whether the docs are served. Like Spring Boot's `springdoc.swagger-ui.enabled` / `springdoc.api-docs.enabled`,
 * an explicit option wins; without one the docs are off when `NODE_ENV` is `production` and on otherwise.
 */
export function docsEnabled(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const env = typeof process !== 'undefined' ? process.env?.NODE_ENV : undefined;
  return env !== 'production';
}

/** Tells the developer, once, why a docs route answers 404 (only when it was switched off by default). */
export function noteDisabledByDefault(what: string, explicit?: boolean): void {
  if (explicit === undefined && !docsEnabled() && typeof console !== 'undefined') {
    console.info(`[hono-swagger] ${what} is disabled because NODE_ENV=production. Pass \`enabled: true\` to serve it.`);
  }
}
