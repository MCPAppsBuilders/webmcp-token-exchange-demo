const name = 'oauth_prepare_token_exchange';
const byId = id => document.getElementById(id);
const store = document.querySelector('[data-webmcp]');
const dialog = byId('approval');

async function post(route, body, signal) {
  const response = await fetch('/api/' + route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  return response.json();
}

async function showSession() {
  const response = await fetch('/api/session');
  const session = await response.json();
  byId('accounts').hidden = Boolean(session.customer);
  byId('sign-out').hidden = !session.customer;
  byId('shop-order').hidden = !session.order;
  if (session.order) {
    byId('shop-order-id').textContent = 'Order ' + session.order.id;
    byId('shop-order-status').textContent = session.order.status;
    byId('shop-order-detail').textContent = session.order.detail;
  }
  byId('store-title').textContent = session.customer ? 'Your orders, ' + session.customer.split(' ')[0] : 'Your orders';
  byId('shop-status').textContent = session.customer
    ? 'You’re signed in. Return to the agent console to request read access.'
    : 'Choose a demo account to see its shipment.';
  return session;
}

function approve(request, signal) {
  if (dialog.open) return Promise.resolve(false);
  byId('consent-scope').textContent = request.scope ?? 'orders:read';
  byId('consent-resource').textContent = request.resource;
  dialog.showModal();
  return new Promise(resolve => {
    const cancel = () => dialog.close('declined');
    dialog.addEventListener('close', () => {
      signal.removeEventListener('abort', cancel);
      resolve(dialog.returnValue === 'approved' && !signal.aborted);
    }, { once: true });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

byId('approve').addEventListener('click', () => dialog.close('approved'));
byId('decline').addEventListener('click', () => dialog.close('declined'));
dialog.addEventListener('cancel', event => {
  event.preventDefault();
  dialog.close('declined');
});
for (const button of document.querySelectorAll('[data-account]')) {
  button.addEventListener('click', async () => {
    await post('login', { account: button.dataset.account });
    await showSession();
  });
}
byId('sign-out').addEventListener('click', async () => {
  await post('logout', {});
  await showSession();
});

const session = await showSession();
const context = document.modelContext;
if (session.runtimeReady && context?.registerTool && context?.getTools && context?.executeTool) {
  try {
    const schema = await fetch('/api/tool-schema').then(response => response.json());
    await context.registerTool({
      name,
      description: 'Request approval and prepare a one-time OAuth exchange credential for the verified MCP server.',
      inputSchema: schema,
      async execute(request, { signal }) {
        const pending = await post('prepare', request, signal);
        if (pending.error) return pending;
        const approved = await approve(pending, signal);
        return post('consent', { consent_id: pending.consent_id, approved }, signal);
      },
    });
    store.dataset.webmcp = 'ready';
    byId('routing').textContent = 'Private WebMCP credential route available in this demo browser.';
  } catch {
    store.dataset.webmcp = 'unavailable';
  }
} else {
  store.dataset.webmcp = 'unavailable';
}
if (store.dataset.webmcp === 'unavailable') {
  byId('routing').textContent = 'Private credential routing is unavailable. This tab cannot issue an exchange credential.';
}
