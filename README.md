# AP Agent v2

An accounts-payable agent. A signed intake feeds a model that only reads the page, then deterministic checks decide whether a bill can post. Business rules live in `@apagent/core` and do not import Cloudflare. The Worker is the first runtime.

Nothing in this repository is a stored invoice, vendor list, or client file. Tests and `pnpm demo` build a document in memory when they run.

The Grok Bot edition is the `apctl` CLI below. The Worker stays in the repo as the durable edition. The bot's skills call the CLI; the model does not do the arithmetic.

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

`pnpm test` and `pnpm typecheck`. `pnpm guard` fails the checkout if a PDF, image, spreadsheet, message file, fixture directory, or non-example address is tracked.

## Grok Bot CLI

`apctl` reads JSON and writes JSON. A non-zero exit is an error object. State lives in `AP_HOME` (default `~/.ap-agent`), which must sit outside any git work tree. The directory is mode 700. Node 24 is the intended runtime; Node 22.13 or newer works because both ship `node:sqlite`. On Node 22 that module prints an experimental warning on stderr. stdout is only the JSON result.

```bash
pnpm install
pnpm --filter @apagent/cli build
export AP_HOME="$(mktemp -d)"
cp settings.example.json "$AP_HOME/settings.json"
OUT="$(mktemp)"
rm "$OUT"
node packages/cli/dist/apctl.mjs demo-invoice --scenario over_limit --out "$OUT"
node packages/cli/dist/apctl.mjs check --home "$AP_HOME" --pdf "$OUT" --submitter sender@example.com
node packages/cli/dist/apctl.mjs slack-card --home "$AP_HOME" --invoice AP-0001
node packages/cli/dist/apctl.mjs decide --home "$AP_HOME" --invoice AP-0001 --action approve --by approver@example.com
node packages/cli/dist/apctl.mjs post --home "$AP_HOME" --invoice AP-0001
node packages/cli/dist/apctl.mjs ledger verify --home "$AP_HOME"
```

`demo-invoice` refuses a path inside a git work tree. `check --pdf` reads only the synthetic marker PDF this command writes. A real invoice is `apctl check --file` with the model's extraction JSON plus `pdfPath`. `post` uses the mock ledger unless `settings.accounting.mode` is `qbo_sandbox` and the token file from settings is present. QuickBooks production is refused. Copy `settings.example.json`; do not commit a filled-in `settings.json` or a token file.

| Command | Role |
|---|---|
| `schema` | Extraction JSON schema and the copy-as-printed prompt |
| `validate` | Issues for one extraction. Does not write the ledger |
| `check` | Validate, duplicates, vendor match, and route. Writes the invoice |
| `decide` | `approve` or `reject` from `pending_approval`. Allowlist, and approver is not the submitter when configured |
| `post` | Mock by default. Sandbox QuickBooks only in `qbo_sandbox` with a mode-600 token file, an idempotency key, and the PDF attached |
| `ledger list`, `ledger show`, `ledger verify` | Rows, one invoice, and the hash-chained event log |
| `digest --since` | Counts, pending older than 24 hours, posted total, oldest open item, audit head |
| `demo-invoice` | One synthetic PDF for `happy`, `over_limit`, `duplicate`, `new_vendor`, `math_error`, or `not_invoice` |
| `slack-card` | The approval message. `--channel` and `--ts` record where it was posted |

`autoPost` defaults to false, so a clean bill still waits for a human. The account map's `local:` ids are fine for the mock and refused for QuickBooks until they are replaced. Skill drafts in `skills/` name the `apctl` calls and stay free of channel ids and real addresses.

## Not done yet

Claude and QuickBooks are not called live. Email Routing is not bound to a domain. Slack, amount tiers, reminders, purchase-order matching, an accuracy eval, and a second accounting system are later work. The 48 hour approval timeout is implemented in the workflow and was not left running.
