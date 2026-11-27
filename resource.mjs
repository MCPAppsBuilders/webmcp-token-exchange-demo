import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod';
import { json, orders, scope, statusTool } from './shared.mjs';

export function makeResource(config, verifyAccess, audit) {
  return async (req, res) => {
    if (req.method === 'GET' && req.url === '/.well-known/oauth-protected-resource/mcp') {
      return json(res, 200, { resource: config.resource, authorization_servers: [config.auth],
        scopes_supported: [scope], bearer_methods_supported: ['header'] });
    }
    if (req.url !== '/mcp') return json(res, 404, { error: 'not_found' });
    const challenge = 'Bearer resource_metadata="' + config.resourceMetadata + '", scope="' + scope + '"';
    if (!req.headers.authorization?.startsWith('Bearer ')) {
      return json(res, 401, { error: 'authorization_required' }, { 'www-authenticate': challenge });
    }
    let user;
    try {
      user = await verifyAccess(req.headers.authorization.slice(7));
    } catch {
      return json(res, 401, { error: 'invalid_token' }, { 'www-authenticate': challenge + ', error="invalid_token"' });
    }
    if (!user.scope?.split(' ').includes(scope)) {
      return json(res, 403, { error: 'insufficient_scope' }, {
        'www-authenticate': challenge + ', error="insufficient_scope"',
      });
    }

    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: 'field-supply-orders', version: '0.1.0' });
      server.registerTool(statusTool, {
        description: 'Read shipment status for an order owned by the signed-in customer.',
        inputSchema: z.object({ order_id: z.string().regex(/^[A-Z][0-9]{4}$/) }),
        outputSchema: z.object({ order_id: z.string(), status: z.string(), detail: z.string() }),
        annotations: { readOnlyHint: true },
      }, async ({ order_id }) => {
        const order = orders[order_id];
        if (order?.owner !== user.sub) {
          audit(user.trace_id, 'mcp', 'order_unavailable', 'MCP tool error');
          return { isError: true, content: [{ type: 'text', text: 'Order unavailable.' }] };
        }
        const shipment = { order_id, status: order.status, detail: order.detail };
        audit(user.trace_id, 'mcp', 'shipment_returned', 'MCP tools/call');
        return { content: [{ type: 'text', text: JSON.stringify(shipment) }], structuredContent: shipment };
      });
      return server;
    });
    await toNodeHandler(handler)(req, res);
  };
}
