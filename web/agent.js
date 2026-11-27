const byId = id => document.getElementById(id);
const button = byId('action');
const reset = byId('reset');
const eventList = byId('events');
const timestamp = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium', hourCycle: 'h23' });
const states = {
  idle: ['Start at the storefront', 'Open the merchant tab and sign in to the demo account.', 'Open storefront', 'open'],
  opening: ['Opening the storefront', 'Chrome is opening an isolated merchant session.'],
  shop_open: ['Request read access', 'Sign in as Sam Rivera in the merchant tab, then come back here to request permission.', 'Request authorization', 'prepare'],
  preparing: ['Discovering the MCP server', 'The client is verifying the protected resource and its authorization server.'],
  approval: ['Awaiting your approval', 'Review the requested access in the merchant tab.'],
  authorized: ['MCP access granted', 'The client can now act independently. Close the merchant tab to continue.', 'Close merchant tab', 'close'],
  tab_closed: ['The merchant tab is closed', 'Make a new MCP call with the access granted to the client.', 'Check shipment over MCP', 'check'],
  checking: ['Calling the MCP server', 'The client is requesting the latest shipment status.'],
  completed: ['Shipment status received', 'The MCP tool returned a result after Chrome closed the merchant tab.'],
  ended: ['Run ended', 'Start a fresh merchant session to try again.'],
};
const operations = {
  tab_opened: 'Merchant tab opened',
  signed_in: 'Customer signed in',
  signed_out: 'Customer signed out',
  initial_challenge: 'MCP requests authorization',
  discovery_verified: 'Resource and issuer verified',
  webmcp_discovered: 'Native WebMCP tool discovered',
  webmcp_invoked: 'Native WebMCP tool invoked',
  approval_recorded: 'Customer approved read access',
  approval_declined: 'Customer declined access',
  session_required: 'Merchant session required',
  credential_route_unavailable: 'Credential route unavailable',
  subject_issued: 'Website issued a one-time subject token',
  credential_routed: 'Subject token passed to MCP client',
  access_issued: 'Authorization server issued an access token',
  tab_closed: 'Merchant tab closed',
  shipment_returned: 'MCP returned the shipment status',
  order_unavailable: 'Order ownership check denied access',
  authorization_stopped: 'Authorization stopped',
};
const sources = { mcp: 'MCP SERVER', oauth: 'AUTH SERVER', merchant: 'MERCHANT', browser: 'CHROME', agent: 'AGENT' };
let pending = false;
let lastEvents = '';
let action;

function render(data) {
  const [title, help, label, operation] = states[data.stage];
  byId('state-title').textContent = title;
  byId('status').textContent = data.error ?? help;
  byId('status').classList.toggle('error', Boolean(data.error));
  byId('resource').textContent = data.resource;
  byId('trace-id').textContent = data.trace?.slice(0, 8) ?? 'Awaiting run';
  byId('model').textContent = JSON.stringify(data.model, null, 2);
  button.hidden = !label;
  button.disabled = pending;
  button.textContent = label ?? '';
  action = operation;
  reset.hidden = !['shop_open', 'authorized', 'tab_closed', 'completed', 'ended'].includes(data.stage);
  reset.disabled = pending;
  const observed = new Set(data.events.map(event => event.operation));
  const milestones = ['signed_in', 'approval_recorded', 'access_issued', 'shipment_returned'];
  const sessionIsCurrent = data.events.findLast(event => ['signed_in', 'signed_out'].includes(event.operation))
    ?.operation === 'signed_in';
  const completed = [sessionIsCurrent, ...milestones.slice(1).map(operation => observed.has(operation))];
  const firstIncomplete = completed.indexOf(false);
  document.querySelectorAll('[data-step]').forEach((step, index) => {
    const done = completed[index];
    step.dataset.state = done ? 'done' : index === firstIncomplete ? 'current' : '';
    if (index === firstIncomplete) step.setAttribute('aria-current', 'step');
    else step.removeAttribute('aria-current');
  });
  const serialized = JSON.stringify(data.events);
  if (serialized !== lastEvents) {
    lastEvents = serialized;
    const atBottom = eventList.scrollHeight - eventList.clientHeight - eventList.scrollTop < 10;
    eventList.replaceChildren(...data.events.map(event => {
      const row = document.createElement('li');
      for (const [tag, className, value] of [
        ['time', 'event-time', timestamp.format(new Date(event.at))],
        ['strong', 'event-source', sources[event.source]],
        ['span', 'event-label', operations[event.operation] ?? event.operation],
        ['small', 'event-outcome', event.outcome],
      ]) {
        const element = document.createElement(tag);
        element.className = className;
        element.textContent = value;
        if (tag === 'time') element.dateTime = event.at;
        row.append(element);
      }
      return row;
    }));
    if (atBottom) eventList.scrollTop = eventList.scrollHeight;
    byId('empty').hidden = Boolean(data.events.length);
  }
  byId('result').hidden = !data.result;
  if (data.result) {
    byId('order-id').textContent = 'Order ' + data.result.order_id;
    byId('shipment-status').textContent = data.result.status;
    byId('shipment-detail').textContent = data.result.detail;
  }
}

async function send(operation) {
  pending = true;
  button.disabled = reset.disabled = true;
  try {
    const response = await fetch('/api/' + operation, { method: 'POST' });
    if (!response.ok) throw new Error();
    render(await response.json());
  } catch {
    byId('status').textContent = 'This step could not start. Check the current state and try again.';
  } finally {
    pending = false;
    button.disabled = reset.disabled = false;
  }
}

button.addEventListener('click', () => void send(action));
reset.addEventListener('click', () => void send('open'));
async function poll() {
  try {
    if (!pending) {
      const response = await fetch('/api/state');
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!pending) render(data);
    }
  } catch {
    byId('status').textContent = 'The local agent console is disconnected.';
  } finally {
    setTimeout(poll, 500);
  }
}
void poll();
