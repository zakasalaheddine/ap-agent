---
name: ap-validate
description: Use after extraction. Runs apctl check and returns the route, issues, duplicate result, and vendor match. Does not override the route and does not post.
---

# AP validate

`apctl check` owns the arithmetic, the duplicate rules, the vendor match, and the route. Repeat those results. Do not add totals, drop an issue, or change `auto` / `approval` / `exception`.

## Steps

1. Build a JSON object with `extraction` (the model JSON), `pdfPath` (the saved file), `submitter` (the sender), and `source` (`email` or `demo`).
2. Run `apctl check --file <that json>`. For a synthetic demo PDF only, `apctl check --pdf <path> --submitter <sender>` is enough: the CLI reads its own markers. A real invoice must pass extraction JSON. The synthetic reader is not a general PDF parser.
3. Read `status`, `route`, `issues`, `duplicate`, `vendorMatch`, and `policyVersion` from the JSON. The invoice id looks like `AP-0001`.
4. Hand the id to the next skill:
   - `duplicate` or `exception`: `ap-exceptions`. Do not post.
   - `pending_approval`: `ap-approve-slack`.
   - `approved`: `ap-post`. This happens only when policy allows auto-post.

## Stop

If `apctl` exits non-zero, stop and report `error` and `message`. Do not post.
