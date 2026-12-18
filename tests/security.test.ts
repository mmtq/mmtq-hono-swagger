import { describe, it, expect } from 'vitest';
import { scan, HEADER } from './helpers';
import { parseSecurity } from '../src/core/jsdoc-parser';
import { securityPresets } from '../src/core/security';

describe('@security JSDoc', () => {
  it('parses every supported form', () => {
    expect(parseSecurity('BearerAuth')).toEqual([{ BearerAuth: [] }]);
    expect(parseSecurity('BearerAuth | Session')).toEqual([{ BearerAuth: [] }, { Session: [] }]);
    expect(parseSecurity('BearerAuth & ApiKey')).toEqual([{ BearerAuth: [], ApiKey: [] }]);
    expect(parseSecurity('OAuth2 read:users write:users')).toEqual([{ OAuth2: ['read:users', 'write:users'] }]);
    expect(parseSecurity('{"BearerAuth": []}')).toEqual([{ BearerAuth: [] }]);
    // The README form: a JSON array. Previously produced an invalid nested array.
    expect(parseSecurity('[{"BearerAuth": []}, {"Session": []}]')).toEqual([{ BearerAuth: [] }, { Session: [] }]);
    expect(parseSecurity('none')).toEqual([]);
    expect(parseSecurity('{broken')).toBeUndefined();
  });

  it('applies global security, @public overrides and adds 401 responses', () => {
    const { doc, lint } = scan({
      'app.ts': `${HEADER}
        const app = new Hono();
        app.get('/private', (c) => c.text('x'));
        /** @public */
        app.get('/health', (c) => c.text('ok'));
        /** @security ApiKey */
        app.get('/machine', (c) => c.text('x'));`
    }, {
      assemble: {
        security: [{ BearerAuth: [] }],
        securitySchemes: { BearerAuth: securityPresets.bearer(), ApiKey: securityPresets.apiKeyHeader('x-api-key') }
      }
    });
    expect(doc.security).toEqual([{ BearerAuth: [] }]);
    expect(doc.paths['/private'].get.security).toBeUndefined();
    expect(doc.paths['/private'].get.responses['401']).toEqual({ description: 'Unauthorized' });
    expect(doc.paths['/health'].get.security).toEqual([]);
    expect(doc.paths['/health'].get.responses['401']).toBeUndefined();
    expect(doc.paths['/machine'].get.security).toEqual([{ ApiKey: [] }]);
    expect(lint).toEqual([]);
  });

  it('warns about security schemes that are not defined', () => {
    const { lint } = scan({
      'app.ts': `${HEADER}
        const app = new Hono();
        /** @security Typo */
        app.get('/x', (c) => c.text('x'));`
    });
    expect(lint.map(d => d.message)).toEqual(['GET /x uses security scheme "Typo" which is not defined in securitySchemes']);
  });
});

describe('auth middleware', () => {
  it('auto-detects hono/bearer-auth, hono/jwt (header and cookie) and hono/basic-auth', () => {
    const { doc, lint } = scan({
      'app.ts': `${HEADER}
        import { bearerAuth } from 'hono/bearer-auth';
        import { jwt } from 'hono/jwt';
        import { basicAuth } from 'hono/basic-auth';
        const app = new Hono();
        app.get('/token', bearerAuth({ token: 'x' }), (c) => c.text('x'));
        app.get('/jwt', jwt({ secret: 's' }), (c) => c.text('x'));
        app.get('/jwt-cookie', jwt({ secret: 's', cookie: 'access_token' }), (c) => c.text('x'));
        app.get('/admin', basicAuth({ username: 'a', password: 'b' }), (c) => c.text('x'));
        app.get('/open', (c) => c.text('x'));`
    });
    expect(doc.paths['/token'].get.security).toEqual([{ bearerAuth: [] }]);
    expect(doc.paths['/jwt'].get.security).toEqual([{ bearerAuth: [] }]);
    expect(doc.paths['/jwt-cookie'].get.security).toEqual([{ cookieAuth: [] }]);
    expect(doc.paths['/admin'].get.security).toEqual([{ basicAuth: [] }]);
    expect(doc.paths['/open'].get.security).toBeUndefined();
    expect(doc.components!.securitySchemes).toEqual({
      bearerAuth: { type: 'http', scheme: 'bearer' },
      cookieAuth: expect.objectContaining({ type: 'apiKey', in: 'cookie', name: 'access_token' }),
      basicAuth: { type: 'http', scheme: 'basic' }
    });
    expect(lint).toEqual([]);
  });

  it('reuses configured scheme names for auto-detected middleware', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        import { jwt } from 'hono/jwt';
        const app = new Hono();
        app.use('/api/*', jwt({ secret: 's' }));
        app.get('/api/me', (c) => c.text('x'));`
    }, {
      securitySchemes: { JWT: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      assemble: { securitySchemes: { JWT: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } }
    });
    expect(doc.paths['/api/me'].get.security).toEqual([{ JWT: [] }]);
    expect(Object.keys(doc.components!.securitySchemes!)).toEqual(['JWT']);
  });

  it('maps custom middleware (better-auth style sessions) by name, through app.use() and sub-routers', () => {
    const { doc } = scan({
      'auth.ts': `
        import { createMiddleware } from 'hono/factory';
        export const requireSession = createMiddleware(async (c, next) => {
          // const session = await auth.api.getSession({ headers: c.req.raw.headers })
          const session = null as null | { user: { id: string } };
          if (!session) return c.json({ message: 'Unauthorized' }, 401);
          await next();
        });
        export const requireRole = (role: string) => createMiddleware(async (_c, next) => { await next(); });`,
      'admin.ts': `${HEADER}
        import { requireRole } from './auth';
        export const admin = new Hono();
        admin.use('*', requireRole('admin'));
        admin.get('/stats', (c) => c.text('x'));`,
      'app.ts': `${HEADER}
        import { requireSession } from './auth';
        import { admin } from './admin';
        const app = new Hono();
        app.get('/public', (c) => c.text('x'));
        app.use('/api/*', requireSession);
        app.get('/api/me', (c) => c.json({ id: '1' }));
        app.route('/api/admin', admin);
        app.get('/later', (c) => c.text('x'));`
    }, {
      securityMiddleware: { requireSession: 'Session', requireRole: 'Session & AdminKey' },
      assemble: { securitySchemes: { Session: securityPresets.betterAuth(), AdminKey: securityPresets.apiKeyHeader() } }
    });
    expect(doc.paths['/public'].get.security).toBeUndefined();
    expect(doc.paths['/api/me'].get.security).toEqual([{ Session: [] }]);
    // Router-level middleware is closer than the parent's and wins
    expect(doc.paths['/api/admin/stats'].get.security).toEqual([{ Session: [], AdminKey: [] }]);
    expect(doc.paths['/later'].get.security).toBeUndefined();
    expect(doc.components!.securitySchemes!.Session).toEqual(expect.objectContaining({ type: 'apiKey', in: 'cookie', name: 'better-auth.session_token' }));
  });

  it('ignores middleware registered after the route (Hono executes in registration order)', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        import { bearerAuth } from 'hono/bearer-auth';
        const app = new Hono();
        app.get('/before', (c) => c.text('x'));
        app.use('*', bearerAuth({ token: 't' }));
        app.get('/after', (c) => c.text('x'));`
    });
    expect(doc.paths['/before'].get.security).toBeUndefined();
    expect(doc.paths['/after'].get.security).toEqual([{ bearerAuth: [] }]);
  });

  it('lets JSDoc override middleware security', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        import { bearerAuth } from 'hono/bearer-auth';
        const app = new Hono();
        app.use('*', bearerAuth({ token: 't' }));
        /** @public */
        app.get('/login', (c) => c.text('x'));`
    });
    expect(doc.paths['/login'].get.security).toEqual([]);
  });

  it('does not emit header parameters for Authorization (handled by security schemes)', () => {
    const { doc } = scan({
      'app.ts': `${HEADER}
        const app = new Hono();
        app.get('/x', zValidator('header', z.object({ Authorization: z.string() })), (c) => c.text('x'));`
    });
    expect(doc.paths['/x'].get.parameters).toBeUndefined();
  });
});

describe('security presets', () => {
  it('produces valid schemes', () => {
    expect(securityPresets.bearer({ bearerFormat: 'JWT' })).toEqual({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' });
    expect(securityPresets.betterAuth({ secure: true }).name).toBe('__Secure-better-auth.session_token');
    expect(securityPresets.cookie('sid')).toEqual(expect.objectContaining({ type: 'apiKey', in: 'cookie', name: 'sid' }));
    expect(securityPresets.apiKeyHeader()).toEqual({ type: 'apiKey', in: 'header', name: 'x-api-key' });
  });
});
