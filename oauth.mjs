import { randomUUID } from 'node:crypto';
import { generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { accessType, clientId, grantType, json, jwtType, requestBody, sameSecret, scope, secret } from './shared.mjs';

const algorithm = 'ES256';
const assertionPurpose = 'webmcp-subject+jwt';
const now = () => Math.floor(Date.now() / 1000);
const subjectLifetime = 60;
const accessLifetime = 300;

export async function makeOAuth(config, audit) {
  const websiteKeys = await generateKeyPair(algorithm);
  const accessKeys = await generateKeyPair(algorithm);
  const issuance = new Map();
  const credentials = new Map([[clientId, secret()], ['other-agent', secret()]]);
  const accountMap = new Map([['sam', 'sam'], ['alex', 'alex']]);
  const recordKey = (issuer, id) => JSON.stringify([issuer, id]);

  async function issue({ account, trace, lifetime = subjectLifetime, audience = config.auth }) {
    const issuedAt = now();
    for (const [key, record] of issuance) if (record.expiresAt <= issuedAt) issuance.delete(key);
    const record = { account, trace, client: clientId, resource: config.resource, scope,
      expiresAt: issuedAt + lifetime };
    const id = randomUUID();
    const subjectToken = await new SignJWT({ client_id: record.client, resource: record.resource, scope })
      .setProtectedHeader({ alg: algorithm, typ: assertionPurpose })
      .setIssuer(config.shop).setAudience(audience).setSubject(account)
      .setJti(id).setIssuedAt(issuedAt).setExpirationTime(record.expiresAt).sign(websiteKeys.privateKey);
    issuance.set(recordKey(config.shop, id), record);
    audit(trace, 'merchant', 'subject_issued', 'HTTP 200');
    return { subject_token: subjectToken, subject_token_type: jwtType, expires_in: lifetime };
  }

  function clientAuthorization(id = clientId) {
    return 'Basic ' + Buffer.from(id + ':' + credentials.get(id)).toString('base64');
  }

  function authenticatedClient(req) {
    const [, basic] = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(req.headers.authorization ?? '') ?? [];
    if (!basic) return;
    const [id, supplied, ...extra] = Buffer.from(basic, 'base64').toString().split(':');
    const expected = credentials.get(id);
    if (extra.length === 0 && expected && sameSecret(supplied, expected)) return id;
  }

  async function exchange(req, res) {
    if (req.method === 'GET' && req.url === '/.well-known/oauth-authorization-server') {
      return json(res, 200, { issuer: config.auth, token_endpoint: config.tokenEndpoint,
        grant_types_supported: [grantType], token_endpoint_auth_methods_supported: ['client_secret_basic'],
        scopes_supported: [scope] });
    }
    if (req.method !== 'POST' || req.url !== '/token') return json(res, 404, { error: 'not_found' });
    const client = authenticatedClient(req);
    if (!client) {
      return json(res, 401, { error: 'invalid_client' }, { 'www-authenticate': 'Basic realm="demo-token"' });
    }
    const form = await requestBody(req, 'application/x-www-form-urlencoded');
    const fields = new Set(['grant_type', 'subject_token', 'subject_token_type', 'resource', 'requested_token_type', 'scope']);
    const reject = (error, trace) => {
      audit(trace, 'oauth', error, 'HTTP 400');
      return json(res, 400, { error });
    };
    for (const key of form.keys()) {
      if (!fields.has(key) || form.getAll(key).length !== 1) return reject('invalid_request');
    }
    if (form.get('grant_type') !== grantType) return reject('unsupported_grant_type');
    if (!form.get('subject_token') || form.get('subject_token_type') !== jwtType ||
      form.get('requested_token_type') !== accessType) return reject('invalid_request');
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(form.get('subject_token'), websiteKeys.publicKey, {
        algorithms: [algorithm], issuer: config.shop, audience: config.auth, typ: assertionPurpose,
        requiredClaims: ['jti', 'sub', 'iat', 'exp'],
      }));
    } catch {
      return reject('invalid_request');
    }
    const key = recordKey(claims.iss, claims.jti);
    const grant = issuance.get(key);
    if (!grant || grant.expiresAt <= now()) return reject('invalid_request');
    const account = accountMap.get(claims.sub);
    if (!account || claims.sub !== grant.account || claims.client_id !== grant.client ||
      claims.resource !== grant.resource || claims.scope !== grant.scope || client !== grant.client) {
      return reject('invalid_request', grant.trace);
    }
    if (form.get('resource') !== grant.resource) return reject('invalid_target', grant.trace);
    if ((form.get('scope') ?? scope) !== grant.scope) return reject('invalid_scope', grant.trace);

    // Claim the record synchronously before signing, so concurrent requests cannot both redeem it.
    issuance.delete(key);
    let token;
    try {
      token = await new SignJWT({ scope: grant.scope, client_id: client, trace_id: grant.trace })
        .setProtectedHeader({ alg: algorithm, typ: 'at+jwt' })
        .setIssuer(config.auth).setAudience(grant.resource).setSubject(account)
        .setJti(randomUUID()).setIssuedAt().setExpirationTime(now() + accessLifetime).sign(accessKeys.privateKey);
    } catch (error) {
      if (grant.expiresAt > now()) issuance.set(key, grant);
      throw error;
    }
    audit(grant.trace, 'oauth', 'access_issued', 'HTTP 200');
    return json(res, 200, { access_token: token, issued_token_type: accessType, token_type: 'Bearer',
      expires_in: accessLifetime, scope: grant.scope });
  }

  async function verifyAccess(token) {
    const { payload } = await jwtVerify(token, accessKeys.publicKey, {
      algorithms: [algorithm], issuer: config.auth, audience: config.resource, typ: 'at+jwt',
      requiredClaims: ['sub', 'iat', 'exp', 'jti'],
    });
    return payload;
  }

  return { issue, exchange, verifyAccess, clientAuthorization };
}
