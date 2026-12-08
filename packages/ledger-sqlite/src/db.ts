import { DatabaseSync } from "node:sqlite";
import { LedgerError } from "./errors.js";

export type SqlValue = string | number | bigint | Uint8Array | null;
export type SqlRow = Record<string, SqlValue>;

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  return db;
}

export function all(db: DatabaseSync, sql: string, params: readonly SqlValue[] = []): SqlRow[] {
  return db.prepare(sql).all(...params) as SqlRow[];
}

export function get(db: DatabaseSync, sql: string, params: readonly SqlValue[] = []): SqlRow | undefined {
  return db.prepare(sql).get(...params) as SqlRow | undefined;
}

export function run(db: DatabaseSync, sql: string, params: readonly SqlValue[] = []): void {
  db.prepare(sql).run(...params);
}

export async function transaction<T>(db: DatabaseSync, fn: () => Promise<T> | T): Promise<T> {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = await fn();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction may already be closed.
    }
    throw error;
  }
}

export function nextCounter(db: DatabaseSync, name: string): number {
  const row = get(
    db,
    `INSERT INTO counters(name, value) VALUES (?, 1)
     ON CONFLICT(name) DO UPDATE SET value = value + 1
     RETURNING value`,
    [name],
  );
  const value = row?.value;
  if (typeof value !== "number" && typeof value !== "bigint") {
    throw new LedgerError("counter_failed", `counter ${name} did not increment`);
  }
  return Number(value);
}

export function asText(value: SqlValue | undefined): string | null {
  if (value === undefined || value === null) return null;
  return String(value);
}

export function asNumber(value: SqlValue | undefined): number | null {
  if (value === undefined || value === null) return null;
  const number = typeof value === "bigint" ? Number(value) : Number(value);
  return Number.isFinite(number) ? number : null;
}

export function requiredText(row: SqlRow, key: string): string {
  const value = asText(row[key]);
  if (value === null) throw new LedgerError("corrupt_row", `column ${key} is missing`);
  return value;
}
