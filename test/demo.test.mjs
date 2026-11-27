import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { generateKeyPair, SignJWT } from 'jose';
import { startDemo } from '../demo.mjs';
import { readShipment, redeem } from '../host.mjs';
import { accessType, checkedFetch, clientId, scope, sessionCookie, toolName } from '../shared.mjs';

let demo;
let panel;
before(async () => {
  demo = await startDemo({ headless: true });
  panel = await demo.browserContext.newPage();
  await panel.setViewportSize({ width: 1360, height: 1024 });
  await panel.goto(demo.settings.agent);
});
after(async () => demo?.close());

const click = (page, name) => page.getByRole('button', { name, exact: true }).click({ timeout: 6000 });
const visible = (page, selector) => page.locator(selector).waitFor({ timeout: 6000 });

async function openShop() {
  const button = demo.host.snapshot().stage === 'idle' ? 'Open storefront' : 'New run';
  await click(panel, button);
  await visible(panel, '#action:text-is("Request authorization")');
  const shop = demo.host.testPage();
  await shop.locator('[data-webmcp]:not([data-webmcp=loading])').waitFor({ timeout: 6000 });
  return shop;
}

test('missing private host route blocks registration and issuance', async () => {
  const outside = await demo.browser.newPage();
  try {
    await outside.goto(demo.settings.shop);
    await outside.locator('[data-webmcp=unavailable]').waitFor({ timeout: 6000 });
    const native = await outside.evaluate(async name => (await document.modelContext.getTools())
      .some(tool => tool.name === name), toolName);
    assert.equal(native, false);
    const result = await outside.evaluate(async () => {
      const headers = { 'content-type': 'application/json' };
      const login = await fetch('/api/login', { method: 'POST', headers, body: JSON.stringify({ account: 'sam' }) });
      const response = await fetch('/api/prepare', { method: 'POST', headers, body: '{}'});
      return { login: login.status, status: response.status, body: await response.json() };
    });
    assert.deepEqual(result, { login: 200, status: 403, body: { error: 'credential_route_unavailable' } });
  } finally {
    await outside.close();
  }
});

test('native WebMCP, denial, ended session and post-close MCP read', async () => {
  const shop = await openShop();
  assert.equal(await shop.locator('[data-webmcp]').getAttribute('data-webmcp'), 'ready');
  assert.equal(await shop.evaluate(() => document.modelContext.registerTool.toString().includes('[native code]')), true);

  await shop.getByRole('button', { name: /Sign in as Sam Rivera/ }).click({ timeout: 6000 });
  await visible(shop, '#shop-order-id:text-is("Order A1042")');
  await click(shop, 'Sign out');
  await visible(shop, '#accounts');
  await click(panel, 'Request authorization');
  await panel.getByText('The merchant session has ended. Sign in and try again.', { exact: true })
    .waitFor({ timeout: 6000 });
  assert(!demo.host.snapshot().events.some(event => event.operation === 'subject_issued'));
  await shop.getByRole('button', { name: /Sign in as Sam Rivera/ }).click({ timeout: 6000 });
  await visible(shop, '#shop-order-id:text-is("Order A1042")');
  const cookies = await shop.context().cookies();
  assert(cookies.some(cookie => cookie.name === sessionCookie && cookie.httpOnly && cookie.secure));

  await click(panel, 'Request authorization');
  await visible(shop, 'dialog[open]');
  if (process.env.DEMO_SCREENSHOTS) await shop.screenshot({ path: process.env.DEMO_SCREENSHOTS + '/approval.png' });
  await click(shop, 'Decline');
  await panel.getByText('The customer declined access.', { exact: true }).waitFor({ timeout: 6000 });
  assert(!demo.host.snapshot().events.some(event => event.operation === 'subject_issued'));
  assert.equal(demo.counts.auth, 2); // Discovery only for both denied runs.

  await click(panel, 'Request authorization');
  await click(shop, 'Allow read access');
  await visible(panel, '#action:text-is("Close merchant tab")');
  assert.equal((await checkedFetch(demo.settings.resource)).status, 401);
  await shop.close();
  assert.equal(shop.isClosed(), true);
  await visible(panel, '#action:text-is("Check shipment over MCP")');
  const shopRequests = demo.counts.shop;
  await click(panel, 'Check shipment over MCP');
  await visible(panel, '#shipment-status:text-is("In transit")');
  assert.equal(demo.counts.shop, shopRequests);
  const { tabOpen, events, model, result } = demo.host.snapshot();
  assert.equal(tabOpen, false);
  assert.deepEqual(result, { order_id: 'A1042', status: 'In transit', detail: 'Left the North Hub sorting center.' });
  assert.deepEqual(model, [
    { kind: 'authorization', status: 'prepared' },
    { kind: 'authorization', status: 'ready' },
    { kind: 'shipment', ...result },
  ]);
  const operations = events.map(event => event.operation);
  assert(operations.indexOf('access_issued') < operations.indexOf('tab_closed'));
  assert(operations.indexOf('tab_closed') < operations.indexOf('shipment_returned'));
  const consolePayload = await (await checkedFetch(demo.settings.agent + '/api/state')).text();
  assert(!/subject_token|access_token|eyJ[A-Za-z0-9_-]+\.|Basic [A-Za-z0-9+/=]+/.test(consolePayload));
  if (process.env.DEMO_SCREENSHOTS) {
    await panel.getByText('Model input preview', { exact: true }).click();
    await panel.screenshot({ path: process.env.DEMO_SCREENSHOTS + '/console.png', fullPage: true });
  }
});

test('console closes the merchant tab and shows an ownership refusal', async () => {
  const shop = await openShop();
  await shop.getByRole('button', { name: /Sign in as Alex Morgan/ }).click({ timeout: 6000 });
  await visible(shop, '#shop-order-id:text-is("Order B2051")');
  await click(panel, 'Request authorization');
  await click(shop, 'Allow read access');
  await click(panel, 'Close merchant tab');
  await visible(panel, '#action:text-is("Check shipment over MCP")');
  assert.equal(shop.isClosed(), true);
  await click(panel, 'Check shipment over MCP');
  await panel.getByText('Order A1042 is unavailable to this account.', { exact: true }).waitFor({ timeout: 6000 });
  assert.equal(demo.host.snapshot().result, undefined);
});

test('OAuth exchange enforces authenticated client, target, scope and one-time redemption', async () => {
  const { settings, oauth } = demo;
  const { subject_token: subject } = await oauth.issue({ account: 'sam' });
  const access = overrides => redeem(settings, oauth.clientAuthorization(), subject, overrides);
  const unauthenticated = await redeem(settings, 'Basic Zm9vOmJhcg==', subject);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await redeem(settings, oauth.clientAuthorization('other-agent'), subject)).status, 400);
  assert.deepEqual(await (await access({ resource: settings.resource + '/other' })).json(), { error: 'invalid_target' });
  assert.deepEqual(await (await access({ scope: scope + ' orders:write' })).json(), { error: 'invalid_scope' });

  const direct = await checkedFetch(settings.resource, { headers: { authorization: 'Bearer ' + subject } });
  assert.equal(direct.status, 401);
  const results = await Promise.all([access(), access()]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 400]);
  const issued = await results.find(result => result.ok).json();
  assert.equal(issued.issued_token_type, accessType);
  assert.equal(issued.expires_in, 300);
  assert.equal((await access()).status, 400);
  const denied = await readShipment(settings, issued.access_token, 'B2051');
  assert.equal(denied.isError, true);
  assert.equal(denied.content[0].text, 'Order unavailable.');
});

test('OAuth exchange rejects expired assertions, untrusted issuers and wrong recipients', async () => {
  const { settings, oauth } = demo;
  const requests = [
    { account: 'sam', lifetime: -1 },
    { account: 'sam', audience: settings.mcp },
  ];
  const key = await generateKeyPair('ES256');
  const untrusted = await new SignJWT({ client_id: clientId, resource: settings.resource, scope })
    .setProtectedHeader({ alg: 'ES256', typ: 'webmcp-subject+jwt' })
    .setIssuer('https://untrusted.example').setAudience(settings.auth).setSubject('sam')
    .setIssuedAt().setJti('untrusted-fixture').setExpirationTime('1m').sign(key.privateKey);
  for (const subject of [untrusted, ...await Promise.all(requests.map(async claims => (await oauth.issue(claims)).subject_token))]) {
    assert.deepEqual(await (await redeem(settings, oauth.clientAuthorization(), subject)).json(), { error: 'invalid_request' });
  }
});
