import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { Client, StreamableHTTPClientTransport, extractResourceMetadataUrl } from '@modelcontextprotocol/client';
import { accessType, checkedFetch, clientId, grantType, json, jwtType, requireOrigin, runtimeCookie,
  scope, secret, sessionCookie, serveAssets, statusTool, toolName } from './shared.mjs';

const assets = {
  '/': ['agent.html', 'text/html; charset=utf-8'],
  '/agent.js': ['agent.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

class FlowError extends Error {}

export async function discover(config, audit, trace) {
  const challenge = await checkedFetch(config.resource);
  const metadataUrl = extractResourceMetadataUrl(challenge);
  const header = challenge.headers.get('www-authenticate') ?? '';
  if (challenge.status !== 401 || String(metadataUrl) !== config.resourceMetadata ||
    !header.includes('scope="' + scope + '"')) {
    throw new FlowError('MCP challenge could not be verified.');
  }
  await challenge.body.cancel();
  audit(trace, 'mcp', 'initial_challenge', 'HTTP 401');
  const resource = await checkedFetch(metadataUrl);
  const metadata = await resource.json();
  if (!resource.ok || metadata.resource !== config.resource ||
    !metadata.authorization_servers?.includes(config.auth) || !metadata.scopes_supported?.includes(scope)) {
    throw new FlowError('Protected resource metadata could not be verified.');
  }
  const authority = await checkedFetch(config.auth + '/.well-known/oauth-authorization-server');
  const server = await authority.json();
  if (!authority.ok || server.issuer !== config.auth || server.token_endpoint !== config.tokenEndpoint ||
    !server.grant_types_supported?.includes(grantType) ||
    !server.token_endpoint_auth_methods_supported?.includes('client_secret_basic') ||
    !server.scopes_supported?.includes(scope)) {
    throw new FlowError('Authorization server metadata could not be verified.');
  }
  audit(trace, 'agent', 'discovery_verified', 'RFC 9728 / RFC 8414');
  return { resource: metadata.resource, authorization_server: server.issuer, client_id: clientId, scope };
}

export async function redeem(config, authorization, subjectToken, changes = {}) {
  return checkedFetch(config.tokenEndpoint, {
    method: 'POST', headers: { authorization, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: grantType, subject_token: subjectToken, subject_token_type: jwtType,
      resource: config.resource, requested_token_type: accessType, scope, ...changes,
    }),
  });
}

export async function readShipment(config, accessToken, orderId) {
  const transport = new StreamableHTTPClientTransport(new URL(config.resource), {
    requestInit: { headers: { authorization: 'Bearer ' + accessToken } },
    fetch: (url, options) => fetch(url, { ...options, redirect: 'error' }),
  });
  const client = new Client({ name: clientId, version: '0.1.0' });
  const options = { timeout: 5000 };
  try {
    await client.connect(transport, options);
    const { tools } = await client.listTools(undefined, options);
    if (!tools.some(tool => tool.name === statusTool)) throw new FlowError('Shipment tool could not be discovered.');
    return await client.callTool({ name: statusTool, arguments: { order_id: orderId } }, undefined, options);
  } finally {
    await client.close();
  }
}

export async function launchBrowser(pin, headless) {
  const executablePath = process.env.DEMO_CHROME_EXECUTABLE;
  return chromium.launch({
    ...(executablePath ? { executablePath } : { channel: 'chrome' }),
    headless,
    args: ['--enable-features=WebMCP,WebMCPTesting', '--ignore-certificate-errors-spki-list=' + pin],
  });
}

export function makeHost(config, runtimes, record, oauth, context) {
  let run;
  let busy = false;

  function snapshot() {
    if (!run) return { stage: 'idle', events: [], model: [], resource: config.resource };
    const { trace, stage, events, model, result, error, expiresAt, shopPage } = run;
    return { trace, stage, events, model, result, error, expiresAt, resource: config.resource,
      tabOpen: Boolean(shopPage && !shopPage.isClosed()) };
  }

  async function openShop() {
    if (run?.shopPage && !run.shopPage.isClosed()) await run.shopPage.close();
    if (run) runtimes.delete(run.key);
    await context.clearCookies({ name: runtimeCookie });
    await context.clearCookies({ name: sessionCookie });
    const active = { key: secret(), trace: randomUUID(), stage: 'opening', events: [], model: [] };
    run = active;
    runtimes.set(active.key, active);
    try {
      await context.addCookies([{ name: runtimeCookie, value: active.key, url: config.shop + '/',
        secure: true, httpOnly: true, sameSite: 'Strict' }]);
      active.shopPage = await context.newPage();
      active.shopPage.on('close', () => {
        runtimes.delete(active.key);
        record(active.trace, 'browser', 'tab_closed', 'Chrome page closed');
        if (active.stage === 'authorized') active.stage = 'tab_closed';
        if (active.stage === 'shop_open') active.stage = 'ended';
      });
      await active.shopPage.goto(config.shop, { timeout: 10_000 });
      await active.shopPage.bringToFront();
      active.stage = 'shop_open';
      record(active.trace, 'browser', 'tab_opened', 'Chrome page opened');
    } catch (error) {
      runtimes.delete(active.key);
      if (active.shopPage && !active.shopPage.isClosed()) await active.shopPage.close();
      active.stage = 'ended';
      active.error = 'Chrome could not open the merchant tab.';
      throw error;
    }
  }

  async function prepare(active) {
    active.stage = 'preparing';
    active.error = null;
    try {
      const input = await discover(config, record, active.trace);
      const page = active.shopPage;
      if (new URL(page.url()).origin !== config.shop) throw new FlowError('Unexpected merchant origin.');
      const discovery = await page.locator('[data-webmcp]').getAttribute('data-webmcp', { timeout: 5000 });
      if (discovery !== 'ready') throw new FlowError('Native WebMCP credential routing is unavailable.');
      const names = await page.evaluate(async () => (await document.modelContext.getTools()).map(tool => tool.name));
      if (!names.includes(toolName)) throw new FlowError('Native WebMCP credential tool was not discovered.');
      record(active.trace, 'browser', 'webmcp_discovered', 'document.modelContext.getTools');
      await page.bringToFront();
      active.stage = 'approval';
      record(active.trace, 'agent', 'webmcp_invoked', toolName);
      const toolResult = await page.evaluate(async ({ origin, toolName, input }) => {
        if (location.origin !== origin) return null;
        const ctx = document.modelContext;
        const tool = (await ctx.getTools()).find(tool => tool.name === toolName && tool.origin === origin);
        return tool ? ctx.executeTool(tool, input) : null;
      }, { origin: config.shop, toolName, input });
      // The native API returns the tool result as a JSON string.
      const subject = typeof toolResult === 'string' ? JSON.parse(toolResult) : toolResult;
      if (subject?.error === 'approval_declined') throw new FlowError('The customer declined access.');
      if (subject?.error === 'session_required') throw new FlowError('The merchant session has ended. Sign in and try again.');
      if (typeof subject?.subject_token !== 'string' || subject.subject_token_type !== jwtType) {
        throw new FlowError('The website did not issue an exchange credential.');
      }
      active.model.push({ kind: 'authorization', status: 'prepared' });
      record(active.trace, 'agent', 'credential_routed', 'Private runtime handoff');
      const response = await redeem(config, oauth.clientAuthorization(), subject.subject_token);
      const result = await response.json();
      if (!response.ok || result.issued_token_type !== accessType || result.token_type !== 'Bearer' ||
        result.scope !== scope || typeof result.access_token !== 'string' || !Number.isInteger(result.expires_in)) {
        throw new FlowError('The token exchange was rejected.');
      }
      active.accessToken = result.access_token;
      active.expiresAt = Date.now() + result.expires_in * 1000;
      active.stage = page.isClosed() ? 'tab_closed' : 'authorized';
      active.model.push({ kind: 'authorization', status: 'ready' });
      const consolePage = context.pages().find(page => page.url() === config.agent + '/');
      if (consolePage) await consolePage.bringToFront().catch(() => {});
    } catch (error) {
      active.error = error instanceof FlowError ? error.message : 'The WebMCP authorization step could not complete.';
      active.stage = active.shopPage.isClosed() ? 'ended' : 'shop_open';
      record(active.trace, 'agent', 'authorization_stopped', 'No MCP access');
    }
  }

  async function check(active) {
    if (active.expiresAt <= Date.now()) {
      delete active.accessToken;
      active.error = 'The access token expired. Start a new run.';
      active.stage = 'ended';
      return;
    }
    active.stage = 'checking';
    active.error = null;
    try {
      const result = await readShipment(config, active.accessToken, 'A1042');
      if (result.isError || !result.structuredContent) throw new FlowError('Order A1042 is unavailable to this account.');
      const { order_id, status, detail } = result.structuredContent;
      active.result = { order_id, status, detail };
      active.model.push({ kind: 'shipment', ...active.result });
      active.stage = 'completed';
    } catch (error) {
      active.error = error instanceof FlowError ? error.message : 'The remote MCP call failed.';
      active.stage = 'tab_closed';
    }
  }

  return {
    snapshot,
    async serve(req, res) {
      if (req.method === 'GET' && req.url === '/api/state') return json(res, 200, snapshot());
      if (req.method === 'GET') return serveAssets(res, req.url, assets);
      if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
      requireOrigin(req, config.agent);
      if (busy) return json(res, 409, { error: 'operation_in_progress' });
      busy = true;
      try {
        if (req.url === '/api/open' && !['opening', 'preparing', 'approval', 'checking'].includes(run?.stage)) {
          await openShop();
        } else if (req.url === '/api/prepare' && run?.stage === 'shop_open' && !run.shopPage.isClosed()) {
          void prepare(run);
        } else if (req.url === '/api/close' && run?.stage === 'authorized') {
          await run.shopPage.close();
        } else if (req.url === '/api/check' && run?.stage === 'tab_closed' && run.shopPage.isClosed()) {
          void check(run);
        } else {
          return json(res, 409, { error: 'step_unavailable' });
        }
        return json(res, 200, snapshot());
      } finally {
        busy = false;
      }
    },
    audit(trace, source, operation, outcome) {
      if (trace && run?.trace === trace) {
        run.events.push({ at: new Date().toISOString(), source, operation, outcome });
        if (run.events.length > 100) run.events.shift();
      }
    },
    testPage: () => run?.shopPage,
  };
}
