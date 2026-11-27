import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const grantType = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const jwtType = 'urn:ietf:params:oauth:token-type:jwt';
export const accessType = 'urn:ietf:params:oauth:token-type:access_token';
export const scope = 'orders:read';
export const clientId = 'order-agent';
export const toolName = 'oauth_prepare_token_exchange';
export const statusTool = 'get_shipment_status';
export const runtimeCookie = '__Host-webmcp-demo-runtime';
export const sessionCookie = '__Host-webmcp-demo-session';
export const orders = Object.freeze({
  A1042: { owner: 'sam', status: 'In transit', detail: 'Left the North Hub sorting center.' },
  B2051: { owner: 'alex', status: 'Delivered', detail: 'Delivered to the recipient.' },
});

export function config(base = Number(process.env.DEMO_PORT_BASE ?? 8460)) {
  if (!Number.isInteger(base) || base < 1024 || base > 65532) throw new Error('Invalid DEMO_PORT_BASE.');
  const shop = 'https://localhost:' + base;
  const auth = 'https://127.0.0.1:' + (base + 1);
  const mcp = 'https://127.0.0.1:' + (base + 2);
  const agent = 'https://127.0.0.1:' + (base + 3);
  return { shop, auth, mcp, agent, resource: mcp + '/mcp', tokenEndpoint: auth + '/token',
    resourceMetadata: mcp + '/.well-known/oauth-protected-resource/mcp' };
}

export const secret = () => randomBytes(32).toString('base64url');
export function sameSecret(left, right) {
  if (typeof left !== 'string' || left.length !== right.length) return false;
  const l = Buffer.from(left);
  const r = Buffer.from(right);
  return l.length === r.length && timingSafeEqual(l, r);
}

export function cookie(req, name) {
  return req.headers.cookie?.split(/;\s*/).find(pair => pair.startsWith(name + '='))?.slice(name.length + 1);
}

export function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(value));
}

export class RequestError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export async function requestBody(req, contentType) {
  if (req.headers['content-type']?.split(';')[0] !== contentType) {
    throw new RequestError(415, 'unsupported_content_type');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new RequestError(413, 'request_too_large');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString();
  if (contentType === 'application/x-www-form-urlencoded') return new URLSearchParams(body);
  try {
    return JSON.parse(body);
  } catch {
    throw new RequestError(400, 'invalid_request');
  }
}

export function requireOrigin(req, origin) {
  if (req.headers.origin !== origin) throw new RequestError(403, 'origin_rejected');
}

export async function serveAssets(res, pathname, routes) {
  const asset = Object.hasOwn(routes, pathname) && routes[pathname];
  if (!asset) return json(res, 404, { error: 'not_found' });
  const [file, type] = asset;
  const bytes = await readFile(new URL('./web/' + file, import.meta.url));
  res.writeHead(200, { 'content-type': type });
  res.end(bytes);
}

export async function checkedFetch(url, options) {
  return fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(5000) });
}
