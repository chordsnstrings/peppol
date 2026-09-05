# ARKS public API (v1)

A REST API for pushing invoices from your own systems. All `/api/v1/*` endpoints
authenticate with an **API key** — create one in **Settings → API** (the key is
shown once). Send it as a bearer token:

```
Authorization: Bearer arks_live_xxxxxxxxxxxxxxxxxxxxxxxx
```

Keys are scoped to one workspace (org). Only the SHA-256 hash is stored; a
revoked key stops working immediately.

A key authenticates a **workspace, not a person**. That is invisible until
something asks who is doing this — the credit override below is the one thing
that does — and then it is the whole answer.

## Endpoints

### `GET /api/v1/invoices`
List invoices. Query: `entityId`, `status` (e.g. `DRAFT`, `SENT`, `COMPLETED`).
→ `{ "invoices": [ … ] }`

### `GET /api/v1/invoices/:id`
Fetch one invoice. → `{ "invoice": { … } }`

### `POST /api/v1/invoices`
Create an invoice. Amounts are integer **minor units** (fils). Totals, VAT per
category, and doc type are computed server-side with the same engine as the app.

```json
{
  "entityId": "ent_…",
  "number": "INV-1042",
  "currency": "USD",
  "fx": { "rateToAED": "3.6725", "source": "CBUAE", "rateDate": "2026-03-01" },
  "issueDate": "2026-03-01",
  "supplyDate": "2026-03-01",
  "dueDate": "2026-03-31",
  "buyer": {
    "nameEn": "Buyer FZE",
    "trn": "100…",
    "peppolId": "0235:100…",
    "email": "ap@buyer.ae",
    "address": { "street": "Office 4, Marasi Drive", "city": "Dubai", "emirate": "DU", "country": "AE" }
  },
  "lines": [
    { "description": "Consulting", "qty": 2, "unitPriceMinor": 50000, "taxProfileCode": "STANDARD_5" }
  ],
  "notes": "PO 88421",
  "send": true
}
```

- `send: true` also runs the send pipeline (validate → PINT AE UBL + Tax Data
  Document → gateway → apply MLS). Omit it to create a DRAFT.
- Tax profile codes: `STANDARD_5`, `ZERO_EXPORT`, `ZERO_OTHER`, `EXEMPT`,
  `OUT_OF_SCOPE`, `REVERSE_CHARGE`, `DESIGNATED_ZONE`, `MARGIN_SCHEME`. A line
  omitting it is `STANDARD_5`; `unitCode` defaults to `C62` (each).
- A `MARGIN_SCHEME` line needs `marginPurchaseMinor` — what the item cost.
  Article 29 taxes the margin, so without it there is no margin to tax.
- Dates default: `issueDate` today, `supplyDate` the issue date, `dueDate` 30
  days after supply.
- → `201 { "invoice": { … }, "blocked"?: "NOT_ON_NETWORK", "simulated"?: true }`

**`buyer.address` is required**, and it needs a `country`. BR-08 and BR-10 make
the customer's postal address group mandatory in PINT AE, BR-09 and BR-11 make
the country code inside it mandatory, and Article 59(1)(b)–(c) of the Executive
Regulation asks for the parties' addresses on the face of the document. A
payload without one used to be accepted and sent: the UBL serializer writes `AE`
for a party that carries no address at all, so the document reached the buyer and
the FTA stating a jurisdiction nobody had given — a guess presented as a fact.
A send now refuses it instead (`AE-0204`), which is why that fallback is no
longer reachable by anything this API transmits. `emirate` takes this product's
own code (`AZ`, `DU`, `SH`, `AJ`, `UQ`, `RK`, `FU`) and is written out in full on
the document, because BT-39 is a subdivision name.

The same rule applies to your own entity's address (`AE-0210`) — fix that one in
**Settings → Business details**, not in the payload.

**`fx` is required for a foreign-currency invoice that charges tax.** Article 69
of Federal Decree-Law 8/2017 requires the tax to be converted to AED, and
Article 59(1)(k) of the Executive Regulation requires the converted figure and
the rate to appear on the invoice. There was no field for it, so an invoice
raised through this API in any currency but AED could not state the one
particular that makes it valid.

- `rateToAED` — dirhams per unit of the invoice currency, as a decimal string
  (`"3.6725"`). Anything that will not parse as a positive decimal is dropped
  rather than repaired, and the document is then treated as carrying no rate.
- `source` — `CBUAE` only if you say so. It is a claim about where the rate came
  from and this API cannot check it, so anything else is recorded (and printed)
  as a manual rate.
- `rateDate` — defaults to the supply date, which is the date Article 69 fixes
  the conversion at.

A foreign-currency document that charges no tax — a zero-rated export, an exempt
supply — has nothing to convert. It sends without `fx`, and the missing rate is
reported as a warning rather than a refusal.

### `POST /api/v1/invoices/:id/send`
Run the send pipeline for an existing invoice.
→ `{ "invoice": { … }, "blocked"?: "NOT_ON_NETWORK", "simulated"?: true }`

Optional body:

```json
{ "creditOverrideReason": "Cash on delivery agreed with the customer" }
```

See **A send can be refused on credit** below for what that does and does not do
for an API key.

### `POST /api/v1/validate`
Validate a payload (same body as create) **without persisting**.
→ `{ "canSend": boolean, "issues": [ … ], "totals": { … }, "docType": "TAX_INVOICE" }`

The blocking issues that make a send answer `422` are these same `issues`, so a
client can find the missing address or the missing rate before it creates
anything.

### `GET /api/v1/usage`
This year's billing meter for one entity. Query: `entityId` (required).

```json
{
  "entityId": "ent_…",
  "year": 2026,
  "used": 37,
  "included": 100,
  "plan": "FREE_MANDATE",
  "remaining": 63,
  "overage": 0
}
```

`used` counts billable exchanges — one per successful transmission, idempotent
per invoice, so a re-send is not a second one. `included` is the allowance in
force for the workspace, which is the plan's unless an operator has granted more.
`remaining` is floored at zero and `overage` is what has been used past the
allowance, so on an entity that is over you get `"remaining": 0` and a non-zero
`overage` rather than a negative number to interpret.

An `entityId` this workspace does not have is `404`, not a meter reading of nought.

## Errors

- `400` — `entityId` is missing.
- `401` — missing / invalid / revoked key.
- `402` — the workspace has no active subscription, so nothing may be
  transmitted. Subscribe in the app.
- `403` — a `creditOverrideReason` was tendered by a caller that names nobody.
- `404` — entity or invoice not found (within your workspace).
- `409` — the customer's credit limit refused the sale.
- `422` — the invoice has blocking validation issues (see `issues`), or it is a
  proforma, or it was cancelled. A proforma is not transmitted; convert it to a
  tax invoice first.
- `423` — the workspace is locked (suspended or read-only).
- `503` — sending is paused platform-wide, **or** the entity is activated for
  live transmission on a deployment whose gateway driver is a simulator. The
  second is a server misconfiguration, and the message says which environment
  variables lift it.

A failed `send` on `POST /api/v1/invoices` still answers with the created
invoice: it is kept as a draft, and the reason arrives as `sendError` rather
than `error`, so a client can fix the document and call
`POST /api/v1/invoices/:id/send` rather than raising a second one.

`200` with `"blocked": "NOT_ON_NETWORK"` is not an error: the document is
valid, but the buyer is not reachable on the Peppol network, so nothing was
transmitted and the invoice carries `exchangeStatus: "UNDELIVERABLE_NO_PARTICIPANT"`.
Confirm the buyer's Peppol ID and send again.

## A send can be refused on credit

Sending a draft finalises it, and finalising is where the customer's credit
limit is checked — so a send now comes back `409` when the customer is over
their limit, on hold, or too far past due:

```json
{
  "error": "INV-1042 was not sent. Refused, on 1 ground. Marina Works LLC carries AED 150,000.00 and AED 105,000.00 more would take them to AED 255,000.00, which is AED 55,000.00 over their limit of AED 200,000.00. Take payment on account, raise the limit deliberately, or have it approved. Marina Works LLC carries AED 150,000.00 against a limit of AED 200,000.00, and INV-1042 would take them to AED 255,000.00. Whoever holds \"ar.credit_hold\" can finalise it anyway from the invoice, on a reason that goes onto its timeline…"
}
```

The figures travel in the message on purpose: a refusal that says only
"refused" sends the salesperson to accounts and accounts back to the
salesperson.

What to do about one, in order of what is usually true:

1. **The account should be released or the limit raised.** Somebody in the
   workspace who holds `ar.credit_hold` does that in **Accounting → Credit
   control**, and the next call goes through with nothing changed in your
   payload.
2. **This one sale was agreed anyway.** Send `creditOverrideReason` with the
   words the business agreed it in. It is recorded on the invoice's timeline
   with the limit, the exposure and the grounds — not the phrase "credit
   override", which nobody can weigh six months later.
3. **But an override has to be somebody's.** The permission to let a refusal
   through is a person's, deliberately separate from the permission to raise an
   invoice, so the person who raised it cannot clear their own refusal. An API
   key authenticates a workspace and names nobody, so an override sent with one
   is refused `403` — with the credit grounds still in the message, because the
   reason the sale is stopped is the customer, not the login:

   ```json
   {
     "error": "An override has to be somebody's. This request authenticated a workspace rather than a person, so there is nobody to hold \"ar.credit_hold\". INV-1042 was not sent. …"
   }
   ```

   Until a signed-in person overrides it from the invoice screen, the sale stays
   stopped. That is the control working, not a gap in it.

A credit note is never refused on credit — it reduces what the customer owes —
and neither is a document already finalised in the app, which went through the
gate on the way to `READY` and carries the answer on its timeline.

## Was it really transmitted?

A send that reached the gateway answers with `simulated`. Where it is `true`,
this deployment's gateway driver is a simulator: it wrote the acceptance itself,
nothing reached the Peppol network and nothing was reported to the FTA. Repeat
that qualifier wherever you report the result — an integration that files a
rehearsal as a filing leaves a business believing it has reported invoices it
has not.

The field is absent where the send never got that far, which is every refusal
above except the `503` for a live entity on a simulated deployment: that one
carries `"simulated": true`, because it is the refusal that exists to stop
exactly this.

## Billing / metering

Each successful transmission counts one billable exchange against the entity's
yearly allowance. MD 64 mandates 100 free exchanges per entity per year —
compliance never stops for a billing issue.

Read the meter with `GET /api/v1/usage?entityId=…` above, on the same bearer key
as everything else here. The same figures are on **Settings → Billing** and from
the MCP `get_usage` tool (see `docs/mcp.md`).

`GET /api/usage`, without the `/v1`, is the app's own route for that settings
screen and authenticates a **browser session** — it will refuse a key. It is not
part of this API.
