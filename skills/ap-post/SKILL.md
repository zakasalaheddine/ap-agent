---
name: ap-post
description: Use when an invoice is approved, or policy already marked it approved. Runs apctl post, which files the bill and attaches the PDF. Does not pay the bill and does not email the vendor.
---

# AP post

`apctl post` is the only writer to the accounting system. Do not create a vendor or a bill any other way. Do not schedule a payment.

## Steps

1. Run `apctl ledger show --invoice <id>`. Continue only when `status` is `approved` or `dead_letter`. If it is `posted`, reply with the stored bill id and stop.
2. Run `apctl post --invoice <id>`. The CLI picks the provider from settings: `mock` unless `accounting.mode` is `qbo_sandbox` and the token file exists. Sandbox only. Production is refused.
3. On success, reply in the invoice thread with the bill id, the document number, and that the PDF was attached. `idempotent: true` means the bill was already stored.
4. The CLI retries retryable failures up to `maxPostAttempts`, then marks `dead_letter`. On a non-zero exit, hand the id to `ap-exceptions`. Do not retry again yourself.

## Secrets

The token file path is `accounting.tokenFile`, resolved under `AP_HOME` when relative. The CLI keeps it mode 600 and rewrites it atomically when the refresh token rotates. Never print, store, or repeat token values. Never put them in settings, skills, or memory.
