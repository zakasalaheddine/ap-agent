# AP Agent v2

An accounts-payable agent. A signed intake feeds a model that only reads the page, then deterministic checks decide whether a bill can post. Business rules live in `@apagent/core` and do not import Cloudflare. The Worker is the first runtime.

Nothing in this repository is a stored invoice, vendor list, or client file. Tests and `pnpm demo` build a document in memory when they run.

## What a request does

1. Intake accepts a PDF or image from Email Routing, or from `POST /api/test/invoices` signed with HMAC. A missing secret is a 401.
2. The file is stored in R2 and an invoice row is locked in D1 before any posting. The same file hash cannot become a second active bill.
3. Extraction returns strict JSON. The built-in extractor reads the text markers of a generated document. Claude is optional and off unless you set it.
4. Validation uses integer cents and does not repair the printed total.
5. Routing is `auto`, `approval`, or `exception`. Defaults: auto-approve under 500 USD, confidence at least 0.9, home currency USD, a new vendor needs approval, and a missing due date becomes Net 30.
6. Auto posts through the accounting provider. Approval waits for a different person. Exceptions and duplicates do not post.
7. Events and approvals are append-only.

`inline` (the local default) finishes inside the request. `workflow` returns 202 and runs the same steps in `InvoiceWorkflow`.

## Local samples stay local

These paths are gitignored. Do not commit them:

- `fixtures/`
- `testdata/`
- `samples/`
- `*.pdf`
- `apps/worker/.dev.vars`
- `apps/worker/.wrangler`

To give the local worker a vendor list, put a JSON array in `FIXTURE_VENDORS` inside `.dev.vars`. You can draft that JSON in `fixtures/vendors.json` and paste it into the variable. Each item is `{ "id", "displayName", "email" }`. Leave the variable empty in git. The worker does not read the folder itself.

Tests do not load that folder. They construct a document, render a PDF, and run the pipeline. If a test needs a file from `fixtures/`, skip it when the file is missing instead of committing the file.

## Setup

Node 22 or newer, and pnpm.

```bash
pnpm install
cp apps/worker/.dev.vars.example apps/worker/.dev.vars
```

Replace the two placeholders in `.dev.vars` before anyone else can reach the dev server.

```bash
pnpm dev
```

That applies the D1 migration to the local database and starts Wrangler on http://127.0.0.1:8787. Do not pass `--remote`, and do not create a remote D1 database. The `database_id` in `apps/worker/wrangler.jsonc` is a placeholder.

In another terminal:

```bash
pnpm demo
pnpm demo
pnpm demo --approve
pnpm test
```

`pnpm demo` generates one small document and posts it. With no local vendors it waits for approval. The second run is the same bytes only when the clock still produces the same date fields; otherwise it is a new document. `--approve` posts a pending document as `reviewer@example.com`, who is not the test submitter.

The review page is http://127.0.0.1:8787/review . Paste `REVIEW_API_TOKEN` there.

## API

| Request | Auth | Result |
|---|---|---|
| `GET /health` | none | provider, extractor, execution mode |
| `POST /api/test/invoices` | `X-AP-Timestamp` and `X-AP-Signature` | intake. Body is `{ filename, contentType, contentBase64 }` |
| `GET /api/invoices` | `Authorization: Bearer` | queue |
| `GET /api/invoices/:id` | bearer | invoice, lines, events, extraction |
| `GET /api/invoices/:id/file` | bearer | original file |
| `POST /api/invoices/:id/approve` | bearer | `{ "actor" }`. Actor must differ from the submitter |
| `POST /api/invoices/:id/reject` | bearer | `{ "actor", "reason" }` |
| `GET /api/dead-letters` | bearer | failed 429/5xx steps |
| `POST /api/dead-letters/:id/replay` | bearer | post again |
| `GET /api/settings` | bearer | policy version, no secrets |

The signature is hex HMAC-SHA256 of `${timestamp}.${rawBody}` with `INTAKE_HMAC_SECRET`, valid for five minutes. `pnpm demo` signs the request.

## Wrangler

`apps/worker/wrangler.jsonc` binds `INVOICE_WORKFLOW`, local D1 `DB`, and local R2 `INVOICES`. Non-secret vars there are `EXECUTION_MODE`, `ACCOUNTING_PROVIDER`, `EXTRACTOR`, `REQUIRE_EMAIL_AUTH`, `QBO_ENVIRONMENT`, `ANTHROPIC_MODEL`, and `INTAKE_SENDER_ALLOWLIST`.

`QBO_ENVIRONMENT` must stay `sandbox`. The client refuses anything else.

## Secrets

Names only. Values stay in `.dev.vars` or a secret store.

| Name | Used for |
|---|---|
| `INTAKE_HMAC_SECRET` | test intake HMAC. Fail closed if missing or shorter than 16 characters |
| `REVIEW_API_TOKEN` | review API bearer token. Same rule |
| `ANTHROPIC_API_KEY` | only when `EXTRACTOR=claude` |
| `QBO_CLIENT_ID` | sandbox OAuth, only when `ACCOUNTING_PROVIDER=qbo` |
| `QBO_CLIENT_SECRET` | sandbox OAuth |
| `QBO_REFRESH_TOKEN` | sandbox OAuth |
| `QBO_ACCESS_TOKEN` | optional short-lived sandbox token |
| `QBO_REALM_ID` | sandbox company id |
| `FIXTURE_VENDORS` | optional local vendor JSON. Do not commit a real list |

`ANTHROPIC_MODEL` is a plain variable. Set it to a model your key can call.

Email intake needs `INTAKE_SENDER_ALLOWLIST`. Empty means nobody is accepted. With `REQUIRE_EMAIL_AUTH=true`, the message must show `spf=pass` and `dkim=pass`.

QuickBooks account ids in the default map are `local:` placeholders. The sandbox client rejects those until a settings row replaces them. The thirteen expense categories are `office_supplies`, `software`, `professional_services`, `travel`, `meals`, `utilities`, `rent`, `insurance`, `marketing`, `freight`, `equipment`, `repairs`, and `other`, plus `tax` and `shipping`.

## Tests

`pnpm test` and `pnpm typecheck`.

## Not done yet

Claude and QuickBooks are not called live. Email Routing is not bound to a domain. Slack, amount tiers, reminders, purchase-order matching, an accuracy eval, and a second accounting system are later work. The 48 hour approval timeout is implemented in the workflow and was not left running.
