---
name: ap-setup
description: Use when a new owner is importing the AP template and needs a settings file. Asks the setup questions and writes settings.json. Does not store secrets.
---

# AP setup

Client-specific values live in `settings.json` under `AP_HOME`, not in this skill. Copy `settings.example.json` from the CLI repo as the shape. The example uses example.com placeholders and `local:` account ids.

## Ask, then write

Ask only for what is missing:

- auto-approve limit, confidence floor, and home currency
- whether a new vendor needs approval (`newVendorNeedsApproval`)
- leave `autoPost` false until the owner explicitly turns it on
- approvers, and that the approver must not be the submitter
- approvals channel and ops channel
- sender allowlist
- expense category, tax, and shipping account ids
- accounting system: `mock` now, or `qbo` with `accounting.mode` set to `qbo_sandbox`
- token file path, realm id if they have one, digest day, and retention days

Write the answers to `$AP_HOME/settings.json` and run `apctl validate` only after an extraction exists. Do not put a client secret, refresh token, or access token in that file. The CLI rejects those keys.

## Accounting sandbox

The owner creates their own developer app and completes the browser handshake. They save the token file at `accounting.tokenFile` with mode 600. Tell them the path. Do not ask them to paste the token into chat, and do not copy it into memory.

`apctl post` stays on the mock until `accounting.mode` is `qbo_sandbox` and that file is present. It still refuses production.

## First run

Use `apctl demo-invoice` to write a synthetic PDF outside the git work tree. Then `check`, `slack-card`, `decide`, and `post` against a fresh `AP_HOME`. Do not use a real invoice for the first run.
