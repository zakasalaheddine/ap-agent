import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { addDays, bytesToBase64, sampleDocumentPdf, signIntakeRequest } from "@apagent/core";

const approve = process.argv.includes("--approve");
const base = process.env.AP_AGENT_URL ?? "http://127.0.0.1:8787";
const vars = readDevVars(resolve("apps/worker/.dev.vars"));
const secret = process.env.INTAKE_HMAC_SECRET ?? vars.INTAKE_HMAC_SECRET;
const review = process.env.REVIEW_API_TOKEN ?? vars.REVIEW_API_TOKEN;
if (!secret) {
  console.error("Set INTAKE_HMAC_SECRET in apps/worker/.dev.vars");
  process.exit(1);
}

const invoiceDate = addDays(new Date().toISOString().slice(0, 10), -10);
const pdf = sampleDocumentPdf({
  documentType: "invoice",
  isInvoice: true,
  vendor: "Example Supplies",
  email: "ap@example.com",
  number: "DOC-1",
  invoiceDate,
  dueDate: addDays(invoiceDate, 30),
  currency: "USD",
  confidence: "0.97",
  lines: [{ description: "Item", quantity: "2", unitPrice: "5.00", amount: "10.00", category: "office_supplies" }],
  subtotal: "10.00",
  tax: "0.00",
  shipping: "0.00",
  total: "10.00",
  notes: "Generated at runtime. Not a stored sample.",
});
const body = JSON.stringify({
  filename: pdf.filename,
  contentType: "application/pdf",
  contentBase64: bytesToBase64(pdf.bytes),
});
const timestamp = String(Math.floor(Date.now() / 1000));
const signature = await signIntakeRequest(secret, timestamp, body);
const response = await fetch(`${base}/api/test/invoices`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-ap-timestamp": timestamp,
    "x-ap-signature": signature,
  },
  body,
});
const payload = (await response.json()) as { id?: string; status?: string };
console.log(JSON.stringify({ httpStatus: response.status, ...payload }, null, 2));
if (!response.ok) process.exit(1);
if (!approve) process.exit(0);
if (!review || !payload.id) {
  console.error("Set REVIEW_API_TOKEN to approve");
  process.exit(1);
}
const approved = await fetch(`${base}/api/invoices/${payload.id}/approve`, {
  method: "POST",
  headers: { authorization: `Bearer ${review}`, "content-type": "application/json" },
  body: JSON.stringify({ actor: "reviewer@example.com" }),
});
const approvedBody = (await approved.json()) as Record<string, unknown>;
console.log(JSON.stringify({ httpStatus: approved.status, ...approvedBody }, null, 2));
if (!approved.ok) process.exit(1);

function readDevVars(path: string): Record<string, string> {
  try {
    const text = readFileSync(path, "utf8");
    const out: Record<string, string> = {};
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const split = trimmed.indexOf("=");
      if (split === -1) continue;
      out[trimmed.slice(0, split)] = trimmed.slice(split + 1);
    }
    return out;
  } catch {
    return {};
  }
}
