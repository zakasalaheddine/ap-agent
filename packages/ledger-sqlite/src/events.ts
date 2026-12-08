import { canonicalJson, sha256Hex } from "@apagent/core";
import type { DatabaseSync } from "node:sqlite";
import { all, asNumber, asText, get, requiredText, run, type SqlRow } from "./db.js";
import { LedgerError } from "./errors.js";

/** First link in the chain. A real row hash never equals this value. */
export const GENESIS_HASH = "0".repeat(64);

export type EventRecord = {
  seq: number;
  invoiceId: string | null;
  actor: string;
  action: string;
  payloadHash: string;
  payloadJson: string;
  policyVersion: number | null;
  promptVersion: string | null;
  prevHash: string;
  rowHash: string;
  createdAt: string;
};

export type AppendEventInput = {
  invoiceId: string | null;
  actor: string;
  action: string;
  payload: unknown;
  policyVersion: number | null;
  promptVersion: string | null;
  now: string;
};

type RowHashInput = {
  seq: number;
  invoiceId: string | null;
  actor: string;
  action: string;
  payloadHash: string;
  policyVersion: number | null;
  promptVersion: string | null;
  prevHash: string;
  createdAt: string;
};

export async function hashEventRow(input: RowHashInput): Promise<string> {
  return sha256Hex(
    canonicalJson({
      action: input.action,
      actor: input.actor,
      createdAt: input.createdAt,
      invoiceId: input.invoiceId,
      payloadHash: input.payloadHash,
      policyVersion: input.policyVersion,
      prevHash: input.prevHash,
      promptVersion: input.promptVersion,
      seq: input.seq,
    }),
  );
}

function mapEvent(row: SqlRow): EventRecord {
  const seq = asNumber(row.seq);
  if (seq === null) throw new LedgerError("corrupt_row", "event seq is missing");
  return {
    seq,
    invoiceId: asText(row.invoice_id),
    actor: requiredText(row, "actor"),
    action: requiredText(row, "action"),
    payloadHash: requiredText(row, "payload_hash"),
    payloadJson: requiredText(row, "payload_json"),
    policyVersion: asNumber(row.policy_version),
    promptVersion: asText(row.prompt_version),
    prevHash: requiredText(row, "prev_hash"),
    rowHash: requiredText(row, "row_hash"),
    createdAt: requiredText(row, "created_at"),
  };
}

/** Insert one event. Caller holds the write transaction. */
export async function insertEvent(db: DatabaseSync, input: AppendEventInput): Promise<EventRecord> {
  const payloadJson = canonicalJson(input.payload);
  const payloadHash = await sha256Hex(payloadJson);
  const previous = get(db, "SELECT seq, row_hash FROM events ORDER BY seq DESC LIMIT 1");
  const prevSeq = previous ? asNumber(previous.seq) : 0;
  const seq = (prevSeq ?? 0) + 1;
  const prevHash = previous ? requiredText(previous, "row_hash") : GENESIS_HASH;
  const rowHash = await hashEventRow({
    seq,
    invoiceId: input.invoiceId,
    actor: input.actor,
    action: input.action,
    payloadHash,
    policyVersion: input.policyVersion,
    promptVersion: input.promptVersion,
    prevHash,
    createdAt: input.now,
  });
  run(
    db,
    `INSERT INTO events(
      seq, invoice_id, actor, action, payload_hash, payload_json,
      policy_version, prompt_version, prev_hash, row_hash, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      seq,
      input.invoiceId,
      input.actor,
      input.action,
      payloadHash,
      payloadJson,
      input.policyVersion,
      input.promptVersion,
      prevHash,
      rowHash,
      input.now,
    ],
  );
  return {
    seq,
    invoiceId: input.invoiceId,
    actor: input.actor,
    action: input.action,
    payloadHash,
    payloadJson,
    policyVersion: input.policyVersion,
    promptVersion: input.promptVersion,
    prevHash,
    rowHash,
    createdAt: input.now,
  };
}

export function listEvents(db: DatabaseSync, invoiceId?: string): EventRecord[] {
  const rows = invoiceId
    ? all(db, "SELECT * FROM events WHERE invoice_id = ? ORDER BY seq ASC", [invoiceId])
    : all(db, "SELECT * FROM events ORDER BY seq ASC");
  return rows.map(mapEvent);
}

export function headHash(db: DatabaseSync): string {
  const row = get(db, "SELECT row_hash FROM events ORDER BY seq DESC LIMIT 1");
  return row ? requiredText(row, "row_hash") : GENESIS_HASH;
}

export type ChainVerification =
  | { ok: true; events: number; headHash: string }
  | { ok: false; events: number; brokenAt: number; message: string; headHash: null };

export async function verifyEvents(events: readonly EventRecord[]): Promise<ChainVerification> {
  let prev = GENESIS_HASH;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!event) continue;
    const expectedSeq = index + 1;
    if (event.seq !== expectedSeq) {
      return {
        ok: false,
        events: events.length,
        brokenAt: event.seq,
        message: `event sequence skipped at ${event.seq}`,
        headHash: null,
      };
    }
    if (event.prevHash !== prev) {
      return {
        ok: false,
        events: events.length,
        brokenAt: event.seq,
        message: `event ${event.seq} does not follow the previous hash`,
        headHash: null,
      };
    }
    const payloadHash = await sha256Hex(event.payloadJson);
    if (payloadHash !== event.payloadHash) {
      return {
        ok: false,
        events: events.length,
        brokenAt: event.seq,
        message: `event ${event.seq} payload was modified`,
        headHash: null,
      };
    }
    const rowHash = await hashEventRow({
      seq: event.seq,
      invoiceId: event.invoiceId,
      actor: event.actor,
      action: event.action,
      payloadHash: event.payloadHash,
      policyVersion: event.policyVersion,
      promptVersion: event.promptVersion,
      prevHash: event.prevHash,
      createdAt: event.createdAt,
    });
    if (rowHash !== event.rowHash) {
      return {
        ok: false,
        events: events.length,
        brokenAt: event.seq,
        message: `event ${event.seq} row hash does not match`,
        headHash: null,
      };
    }
    prev = event.rowHash;
  }
  return { ok: true, events: events.length, headHash: prev };
}
