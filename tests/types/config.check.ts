import { defineConfig, securityPresets } from '../../src/index';

// Every preset must be usable directly in a typed config (regression: presets returned interfaces
// that were not assignable to the config's passthrough schema).
export default defineConfig({
  info: { title: 'T', version: '1' },
  securitySchemes: {
    Bearer: securityPresets.bearer({ bearerFormat: 'JWT' }),
    Basic: securityPresets.basic(),
    ApiKey: securityPresets.apiKeyHeader('x-api-key'),
    QueryKey: securityPresets.apiKeyQuery(),
    Cookie: securityPresets.cookie('sid'),
    Session: securityPresets.betterAuth({ secure: true }),
    OAuth: securityPresets.oauth2({ clientCredentials: { tokenUrl: 'https://x/token', scopes: { read: 'Read' } } }),
    Oidc: securityPresets.openIdConnect('https://x/.well-known/openid-configuration'),
    Raw: { type: 'http', scheme: 'bearer', 'x-internal': true }
  },
  security: [{ Session: [] }, { Bearer: [] }],
  securityMiddleware: { requireAuth: 'Session | Bearer', requireAdmin: ['Session'], requireScope: [{ OAuth: ['read'] }] }
});
