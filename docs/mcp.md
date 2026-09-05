# Connect your AI to ARKS (MCP server)

ARKS exposes a **remote MCP server** (Model Context Protocol) so you can connect
an AI assistant — Claude, ChatGPT, or Gemini — directly to your workspace and
have it create, validate, send, and look up UAE-compliant invoices in natural
language.

- **Endpoint:** `https://<your-arks-host>/api/mcp`
- **Transport:** Streamable HTTP (stateless), JSON-RPC 2.0
- **Auth (two options):**
  1. **Sign in with OAuth** — for connector UIs (Claude, ChatGPT) that offer a
     "Connect / Sign in" button. Just paste the endpoint URL; the client
     discovers the OAuth server, registers itself, and walks you through a
     consent screen. Nothing to copy.
  2. **API key** as a bearer token (`Authorization: Bearer arks_live_…`) — for
     API/SDK integrations. Create one in **Settings → API**.

The AI acts as your workspace: every tool call is scoped to your org, and you can
revoke an API key (or, for OAuth, the refresh token) to cut access instantly.

## OAuth 2.1 (sign-in)

The endpoint is a full OAuth 2.1 authorization server built for MCP:

- **Discovery:** `GET /.well-known/oauth-protected-resource` (RFC 9728) and
  `GET /.well-known/oauth-authorization-server` (RFC 8414). An unauthenticated
  call to `/api/mcp` returns `401` with a `WWW-Authenticate: … resource_metadata=…`
  header so clients find these automatically.
- **Dynamic Client Registration** (RFC 7591) at `/api/oauth/register` — clients
  self-register; no manual client_id/secret setup.
- **Authorization code + PKCE (S256)** at `/oauth/authorize` — you sign in to
  ARKS and approve the client on a consent screen.
- **Tokens** at `/api/oauth/token` — short-lived JWT access tokens (1h) and
  rotating refresh tokens.

Most connector UIs need only the endpoint URL; they handle the rest.

## Tools exposed

| Tool | What it does |
|------|--------------|
| `list_entities` | List your businesses; get an `entityId` for the other tools |
| `list_customers` | List customers (optionally per entity) |
| `list_invoices` | List invoices (filter by entity / status) |
| `get_invoice` | Fetch one full invoice |
| `validate_invoice` | Check a payload (totals, issues, can-send) without saving |
| `create_invoice` | Create an invoice; `send: true` also transmits it to the FTA/Peppol |
| `send_invoice` | Send an existing invoice (UBL + Tax Data Document → gateway) |
| `get_usage` | This year's billable-exchange usage vs. plan allowance |

Amounts are integer **minor units** (fils; 1 AED = 100).

The tools run the same server logic as the REST API, which means the same
refusals. Three of them account for nearly every failed send, and an assistant
that knows about them beforehand can fill the payload in properly rather than
discovering it a call later:

- **The buyer needs an address, with a country.** BR-08/BR-10 make the group
  mandatory and Article 59(1)(b)-(c) of the Executive Regulation wants it on the
  face of the document. Without one, `create_invoice` still records the draft
  and the send is refused (`AE-0204`).
- **An invoice in any currency but AED needs `fx`.** Article 69 of Federal
  Decree-Law 8/2017 requires the tax to be stated in dirhams and Article
  59(1)(k) requires the rate and the converted figure on the invoice. Pass
  `fx: { rateToAED: "3.6725", source: "CBUAE", rateDate: "2026-03-01" }`;
  `source` is recorded as a manual rate unless you say it came from the CBUAE,
  because nothing here can check that claim. A document that charges no tax has
  nothing to convert and sends without it.
- **The customer's credit limit can stop the sale.** Sending a draft finalises
  it, and that is where the limit is checked, so `send_invoice` can come back
  with the limit, what the customer already carries and where this document
  would take them. See below.

`create_invoice` and `send_invoice` both answer with `simulated`. Where it is
true, this deployment's gateway driver wrote the acceptance itself: nothing
reached the Peppol network and nothing was reported to the FTA. Say so when
reporting the outcome to the person — it is the difference between an invoice
that was filed and a rehearsal of one.

## Credit refusals and the override

Both sending tools take a `creditOverrideReason`: the words the business agreed
the sale in, recorded on the invoice's timeline with the limit, the exposure and
the grounds beside them.

It is not taken on the caller's word. Letting a refused sale through is the same
power as releasing a credit hold — `ar.credit_hold`, deliberately not the grant
that raises an invoice, so whoever raised the document cannot clear their own
refusal — and it is checked against the person who holds it, not against the
connection.

**As things stand, no override sent through a tool is accepted.** This endpoint
hands each tool the tenant it is acting for and not the person behind the token,
so every tool call reaches the credit gate naming nobody, and an override nobody
can be held to is refused:

> An override has to be somebody's. This request authenticated a workspace
> rather than a person, so there is nobody to hold "ar.credit_hold".

The credit grounds and the figures come back with it, because the reason the
sale was stopped is the customer and not the sign-in. So the way past a refusal
today is a person: somebody holding `ar.credit_hold` releases the account or
raises the limit in **Accounting → Credit control**, or finalises that one
invoice over the refusal from the invoice screen. Then the tool sends it.

## Connect from each client

### Claude (API — Messages `mcp_servers`)
```json
{
  "mcp_servers": [
    {
      "type": "url",
      "url": "https://<your-arks-host>/api/mcp",
      "name": "arks",
      "authorization_token": "arks_live_…"
    }
  ]
}
```

### Claude.ai / Claude Desktop (custom connector)
Add a custom connector → remote MCP server → URL `https://<your-arks-host>/api/mcp`,
and set an `Authorization: Bearer arks_live_…` header.

### ChatGPT (Responses API `mcp` tool)
```json
{
  "tools": [
    {
      "type": "mcp",
      "server_label": "arks",
      "server_url": "https://<your-arks-host>/api/mcp",
      "headers": { "Authorization": "Bearer arks_live_…" }
    }
  ]
}
```

### Gemini (google-genai SDK with an MCP client)
Point any MCP client transport at the URL with an `Authorization` header, then
pass the session to Gemini as a tool. Example (Python, `mcp` + `google-genai`):
```python
from mcp.client.streamable_http import streamablehttp_client
client = streamablehttp_client(
    "https://<your-arks-host>/api/mcp",
    headers={"Authorization": "Bearer arks_live_…"},
)
```

## Try it

Once connected, ask your assistant things like:

- *"List my businesses in ARKS."*
- *"Create a draft invoice for Acme FZE: 2 hours consulting at AED 500, 5% VAT."*
- *"Validate it, then send it to the FTA."*
- *"How many e-invoice exchanges have I used this year?"*

## Notes

- Two auth paths are supported: **OAuth 2.1 sign-in** (for connector UIs) and a
  **bearer API key** (for API/SDK use). Both resolve to the same tenant-scoped
  tools.
- The endpoint is stateless and does not open a server→client SSE stream (`GET`
  returns 405); it's a request/response tool server, which is all these tools need.
- CORS is open so browser-based MCP clients can connect; tools always require a
  valid OAuth token or API key, so an open origin can't reach data on its own.
