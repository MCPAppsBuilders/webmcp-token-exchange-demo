import { z } from 'zod';
import { clientId, cookie, json, orders, requestBody, requireOrigin, runtimeCookie, scope, secret,
  serveAssets, sessionCookie } from './shared.mjs';

export const toolInput = z.strictObject({
  resource: z.url(),
  authorization_server: z.url(),
  client_id: z.string(),
  scope: z.string().optional(),
});

const accounts = Object.freeze({
  sam: { name: 'Sam Rivera', order: 'A1042' },
  alex: { name: 'Alex Morgan', order: 'B2051' },
});
const assets = {
  '/': ['shop.html', 'text/html; charset=utf-8'],
  '/shop.js': ['shop.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const cookieAttributes = '; Secure; HttpOnly; SameSite=Strict; Path=/';

export function makeMerchant(config, runtimes, issue, audit) {
  const sessions = new Map();
  const sessionFor = req => {
    const key = cookie(req, sessionCookie);
    const session = sessions.get(key);
    if (session && session.until > Date.now()) return session;
    sessions.delete(key);
  };

  return async (req, res) => {
    const runtime = runtimes.get(cookie(req, runtimeCookie));
    const session = sessionFor(req);
    if (req.method === 'GET' && req.url === '/api/tool-schema') {
      return json(res, 200, z.toJSONSchema(toolInput));
    }
    if (req.method === 'GET' && req.url === '/api/session') {
      const account = session && accounts[session.account];
      const order = account && orders[account.order];
      return json(res, 200, { runtimeReady: Boolean(runtime), customer: account?.name ?? null,
        order: account ? { id: account.order, status: order.status, detail: order.detail } : null });
    }
    if (req.method === 'GET') return serveAssets(res, req.url, assets);
    if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
    requireOrigin(req, config.shop);
    const body = await requestBody(req, 'application/json');
    if (req.url === '/api/login') {
      const account = body?.account;
      if (typeof account !== 'string' || !Object.hasOwn(accounts, account)) {
        return json(res, 400, { error: 'unknown_account' });
      }
      if (session) sessions.delete(cookie(req, sessionCookie));
      const key = secret();
      sessions.set(key, { account, until: Date.now() + 15 * 60_000 });
      audit(runtime?.trace, 'merchant', 'signed_in', 'HTTP 200');
      return json(res, 200, { signedIn: true }, {
        'set-cookie': sessionCookie + '=' + key + cookieAttributes + '; Max-Age=900',
      });
    }
    if (req.url === '/api/logout') {
      sessions.delete(cookie(req, sessionCookie));
      audit(runtime?.trace, 'merchant', 'signed_out', 'HTTP 200');
      return json(res, 200, { signedIn: false }, {
        'set-cookie': sessionCookie + '=' + cookieAttributes + '; Max-Age=0',
      });
    }
    if (req.url === '/api/prepare' || req.url === '/api/consent') {
      const deny = (status, error) => {
        audit(runtime?.trace, 'merchant', error, 'HTTP ' + status);
        return json(res, status, { error });
      };
      if (!runtime) return deny(403, 'credential_route_unavailable');
      if (!session) return deny(401, 'session_required');
      if (req.url === '/api/prepare') {
        const input = toolInput.safeParse(body);
        if (!input.success || input.data.resource !== config.resource ||
          input.data.authorization_server !== config.auth || input.data.client_id !== clientId ||
          (input.data.scope ?? scope) !== scope) {
          return deny(403, 'grant_not_allowed');
        }
        const consentId = secret();
        runtime.pendingConsent = { consentId, session, until: Date.now() + 120_000 };
        return json(res, 200, { consent_id: consentId, resource: config.resource, scope });
      }
      const consent = runtime.pendingConsent;
      if (!consent || consent.consentId !== body?.consent_id || consent.session !== session ||
        consent.until <= Date.now()) {
        return deny(403, 'consent_request_unavailable');
      }
      delete runtime.pendingConsent;
      if (body?.approved !== true) return deny(403, 'approval_declined');
      audit(runtime.trace, 'merchant', 'approval_recorded', 'orders:read');
      return json(res, 200, await issue({ account: session.account, trace: runtime.trace }));
    }
    return json(res, 404, { error: 'not_found' });
  };
}
