---
name: ap-exceptions
description: Use when apctl routes an invoice to exception or duplicate, or when a post fails. Explains the reason in the ops channel and does not retry a post on its own.
---

# AP exceptions

Say what the CLI reported, in plain language. Do not hide an issue to force a post, and do not call `apctl post` from this skill.

## Steps

1. Read `issues` from `apctl check`, or `error` and `message` from a failed `apctl post`. Run `apctl ledger show --invoice <id>` when the id is known.
2. Post that reason to `channels.ops`. Include the invoice id, vendor, total, and the issue codes. Do not include a token or a full mailbox dump.
3. Offer the next step in words only: fix the document and send it again, or leave it closed. A duplicate names the earlier id and is not filed again.
4. A `dead_letter` can be retried later by `apctl post` from `ap-post`, up to the attempt limit already applied. This skill does not loop.

## Stop

If the route was `exception` or `duplicate`, nothing is filed. Do not ask the model to recompute the total.
