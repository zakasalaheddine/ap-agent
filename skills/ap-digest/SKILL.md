---
name: ap-digest
description: Use on the digest day, or when someone asks what is pending in AP. Runs apctl digest and posts the counts. Does not approve or post bills.
---

# AP digest

The digest is counts from the ledger. Do not add the money yourself.

## Steps

1. Read `digestDay` from settings. The usual run is that morning.
2. Choose `--since` as the previous digest, or seven days ago when there is no previous one. Pass an ISO date.
3. Run `apctl digest --since <iso>`.
4. Post a short summary to `channels.ops`. Include:
   - `countsByRoute` and `countsByStatus`
   - `pendingOver24h`
   - `exceptions`
   - `postedCount` and `postedTotalCents` (cents, so 9000 is 90.00)
   - `oldestOpen`
   - `auditHeadHash`
5. When every count is zero and nothing is open, say that nothing is new and stop. Do not invent work.

## Stop

`pendingOver24h` and `oldestOpen` are the current ledger. The counts are invoices created since `--since`. This skill does not approve, reject, or post. Reminders and the approval timeout are for a sweeper routine; it must not treat silence as approval.
