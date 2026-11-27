# WebMCP to remote MCP token exchange

A signed-in customer authorizes their agent to check shipment A1042. The website supplies a one-time credential through a native WebMCP tool. The agent's authenticated OAuth client exchanges it for an MCP access token, closes the storefront tab, and makes a new MCP call to read the shipment.

This is the runnable companion to the [WebMCP discussion](https://github.com/MCPAppsBuilders/webmcp/issues/1) and its [protocol and demo brief](https://github.com/MCPAppsBuilders/webmcp/tree/docs/token-exchange/docs/Token%20Exchange).

## Run the demo

Requires Node.js 22.18 or newer, OpenSSL with `-addext`, and installed Google Chrome with `document.modelContext` tool discovery and execution. The reference run uses Chrome 158. Playwright enables the WebMCP preview in a fresh Chrome session. You can set `DEMO_CHROME_EXECUTABLE` to use a different Chrome installation.

```sh
npm ci
npm start
```

1. In the console that opens in Chrome, select **Open storefront**.
2. Select **Sign in as Sam Rivera**. The store shows Sam's order A1042 and sets a first-party session cookie.
3. Return to the **WebMCP Lab** tab and select **Request authorization**. The client verifies MCP and OAuth metadata, then Chrome opens the consent prompt in the merchant tab.
4. Select **Allow read access**. The console records issuance and exchange. Expand **Model input preview** to see the status messages the host would give a model.
5. Select **Close merchant tab**, or close the actual tab yourself. Once the live trace records its closure, select **Check shipment over MCP**.
6. The MCP tool returns **In transit** for A1042. Try **New run** and decline consent or sign in as Alex Morgan to observe the refusal paths.

The browser pin and temporary certificate are generated at startup. All four listeners bind to loopback, with the merchant on `localhost` and the other components on `127.0.0.1`. The default ports are 8460 through 8463. Set `DEMO_PORT_BASE` to change them. Visit the console in the Chrome window opened by the demo, which trusts that run's certificate.

## What runs on the wire

| Component | Behavior |
| --- | --- |
| Merchant | A first-party, HTTP-only session identifies one of two test customers. The backend checks the desired client, target issuer, canonical resource and scope. It binds the consent prompt to that exact request and session. Approval produces an ES256-signed subject JWT valid for 60 seconds. |
| Browser and host | The storefront registers `oauth_prepare_token_exchange` using `document.modelContext.registerTool()`. The Playwright-controlled host uses Chrome's native `getTools()` and `executeTool()`, checks the tool's origin and parses its JSON result. Only the credential-handling code receives the raw result. |
| MCP client and authorization server | The client reads the protected resource metadata from the 401 challenge and verifies the expected OAuth issuer and token endpoint. It submits a form-encoded [RFC 8693](https://www.rfc-editor.org/rfc/rfc8693.html#section-2) request with `client_secret_basic`. The authorization server checks signature, issuer, recipient, expiry, account, client, resource and scope. It consumes the issuance record once and returns a separate bearer access token for `orders:read` valid for 300 seconds. |
| MCP server | A real Streamable HTTP server implemented with the stable TypeScript SDK v2 validates the access token independently. After the tab closes, the client discovers and calls `get_shipment_status`. The tool checks order ownership before returning the shipment. |

The trace records fixed event names, outcomes and a run correlation ID. The model-input preview is generated from an explicit projection of authorization states and the shipment result.

## Verify

```sh
npm test
```

The suite exercises native Chrome WebMCP and checks that the merchant receives zero additional requests during the post-close MCP read. It also checks that:

- Declining consent or ending the signed-in session yields no subject token or exchange.
- An ordinary browser session without the private route cannot discover the credential tool or obtain a subject token.
- Invalid client authentication, a different authenticated client, a changed target, an expanded scope, an expired assertion, an untrusted issuer and a wrong recipient are rejected.
- Two concurrent redemptions produce exactly one access token, and replay produces no second token.
- The MCP resource rejects a subject token and withholds another customer's order even with a valid access token.
- The host's dashboard payload contains neither token nor the client authentication header.

To write screenshots during the run, create an output directory and set `DEMO_SCREENSHOTS` to its absolute path. Use a different `DEMO_PORT_BASE` if the interactive demo is running.

## Prototype boundary

This demonstration uses ordinary WebMCP registration plus a controlled host. A demo-only, HTTP-only runtime marker enables the private path in the managed Chrome session. The pending question for independent WebMCP hosts is how the site and host can negotiate that result handling before a credential is issued. There is no proposed browser API implemented here. The local model preview makes no model call, and this repository contains no ChatGPT Work or Claude integration.

The four HTTPS origins are hosted by a single local process. Their trust configuration, two sample accounts, signing keys, consent and redemption records, and registered client credentials are generated or defined locally. Cross-operator deployment, durable jobs, refresh tokens, logout revocation and OAuth authorization-code fallback are outside this runnable scenario. Closing the tab and subsequently starting a separate authorized MCP request is the condition demonstrated here.
