import { createHash, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { pathToFileURL } from 'node:url';
import { launchBrowser, makeHost } from './host.mjs';
import { makeMerchant } from './merchant.mjs';
import { makeOAuth } from './oauth.mjs';
import { makeResource } from './resource.mjs';
import { config, json, RequestError } from './shared.mjs';

function listen(origin, tls, handle, onRequest) {
  const expectedHost = new URL(origin).host;
  const server = createServer(tls, async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    if (req.headers.host !== expectedHost) return json(res, 421, { error: 'unexpected_host' });
    onRequest();
    try {
      await handle(req, res);
    } catch (error) {
      if (res.headersSent) return res.destroy();
      if (error instanceof RequestError) return json(res, error.status, { error: error.code });
      return json(res, 500, { error: 'internal_error' });
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    const port = Number(new URL(origin).port);
    // Node can resolve "localhost" to either loopback family depending on local settings.
    server.listen(port, new URL(origin).hostname === 'localhost' ? 'localhost' : '127.0.0.1', () => resolve(server));
  });
}

export async function startDemo({ headless = true, base } = {}) {
  const settings = config(base);
  const tls = { cert: await readFile(process.env.DEMO_CERT), key: await readFile(process.env.DEMO_KEY) };
  const pin = createHash('sha256').update(new X509Certificate(tls.cert).publicKey.export({
    format: 'der', type: 'spki',
  })).digest('base64');
  let host;
  const record = (...args) => host?.audit(...args);
  const runtimes = new Map();
  const oauth = await makeOAuth(settings, record);
  const browser = await launchBrowser(pin, headless);
  const browserContext = await browser.newContext({ viewport: null });
  const merchant = makeMerchant(settings, runtimes, oauth.issue, record);
  const resource = makeResource(settings, oauth.verifyAccess, record);
  host = makeHost(settings, runtimes, record, oauth, browserContext);
  const counts = { shop: 0, auth: 0, mcp: 0, agent: 0 };
  const listeners = [];
  async function close() {
    await browser.close();
    await Promise.all(listeners.map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })));
  }

  try {
    for (const [component, handler] of Object.entries({
      shop: merchant, auth: oauth.exchange, mcp: resource, agent: host.serve,
    })) {
      listeners.push(await listen(settings[component], tls, handler, () => counts[component]++));
    }
  } catch (error) {
    await close();
    throw error;
  }
  return { settings, host, oauth, browser, browserContext, counts, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const demo = await startDemo({ headless: process.env.DEMO_HEADLESS === '1' });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void demo.close());
  try {
    const panel = await demo.browserContext.newPage();
    await panel.goto(demo.settings.agent);
    console.log('Demo console opened in Chrome at ' + demo.settings.agent);
  } catch (error) {
    await demo.close();
    throw error;
  }
}
