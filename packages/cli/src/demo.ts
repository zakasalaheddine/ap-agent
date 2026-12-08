import { sampleDocumentPdf, sha256Hex, type SampleDocument } from "@apagent/core";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { CliError } from "./errors.js";
import { assertOutsideWorkTree } from "./worktree.js";

export const DEMO_SCENARIOS = [
  "happy",
  "over_limit",
  "duplicate",
  "new_vendor",
  "math_error",
  "not_invoice",
] as const;

export type DemoScenario = (typeof DEMO_SCENARIOS)[number];

const WHEN = {
  invoiceDate: "2026-12-01",
  dueDate: "2026-12-31",
  currency: "USD",
  confidence: "0.96",
} as const;

function invoice(input: {
  vendor: string;
  email: string;
  number: string;
  lines: SampleDocument["lines"];
  subtotal: string;
  tax: string;
  shipping: string;
  total: string;
  documentType?: string;
  isInvoice?: boolean;
}): SampleDocument {
  return {
    documentType: input.documentType ?? "invoice",
    isInvoice: input.isInvoice ?? true,
    vendor: input.vendor,
    email: input.email,
    number: input.number,
    ...WHEN,
    lines: input.lines,
    subtotal: input.subtotal,
    tax: input.tax,
    shipping: input.shipping,
    total: input.total,
  };
}

/** `duplicate` is the same bytes as `happy`, so a second check hits the file hash. */
export function scenarioDocument(scenario: DemoScenario): SampleDocument {
  if (scenario === "happy" || scenario === "duplicate") {
    return invoice({
      vendor: "Example Supplies",
      email: "ap@example.com",
      number: "DOC-1001",
      lines: [{ description: "Paper", quantity: "2", unitPrice: "45.00", amount: "90.00", category: "office_supplies" }],
      subtotal: "90.00",
      tax: "0.00",
      shipping: "0.00",
      total: "90.00",
    });
  }
  if (scenario === "over_limit") {
    return invoice({
      vendor: "Example Supplies",
      email: "ap@example.com",
      number: "DOC-1042",
      lines: [
        { description: "Software", quantity: "1", unitPrice: "800.00", amount: "800.00", category: "software" },
        {
          description: "Professional services",
          quantity: "1",
          unitPrice: "400.00",
          amount: "400.00",
          category: "professional_services",
        },
      ],
      subtotal: "1200.00",
      tax: "84.50",
      shipping: "0.00",
      total: "1284.50",
    });
  }
  if (scenario === "new_vendor") {
    return invoice({
      vendor: "Example Freight",
      email: "billing@example.net",
      number: "DOC-3301",
      lines: [{ description: "Delivery", quantity: "1", unitPrice: "75.00", amount: "75.00", category: "freight" }],
      subtotal: "75.00",
      tax: "0.00",
      shipping: "0.00",
      total: "75.00",
    });
  }
  if (scenario === "math_error") {
    return invoice({
      vendor: "Example Supplies",
      email: "ap@example.com",
      number: "DOC-4401",
      lines: [{ description: "Paper", quantity: "2", unitPrice: "10.00", amount: "25.00", category: "office_supplies" }],
      subtotal: "25.00",
      tax: "0.00",
      shipping: "0.00",
      total: "25.00",
    });
  }
  return invoice({
    vendor: "Example Supplies",
    email: "ap@example.com",
    number: "RCPT-1",
    documentType: "receipt",
    isInvoice: false,
    lines: [{ description: "Paper", quantity: "1", unitPrice: "12.00", amount: "12.00", category: "office_supplies" }],
    subtotal: "12.00",
    tax: "0.00",
    shipping: "0.00",
    total: "12.00",
  });
}

export function isDemoScenario(value: string): value is DemoScenario {
  return (DEMO_SCENARIOS as readonly string[]).includes(value);
}

export async function writeDemoInvoice(scenario: DemoScenario, outPath: string): Promise<{
  path: string;
  bytes: number;
  sha256: string;
  scenario: DemoScenario;
}> {
  const absolute = assertOutsideWorkTree(outPath);
  if (existsSync(absolute)) {
    throw new CliError("output_exists", "refusing to overwrite an existing file");
  }
  const parent = dirname(absolute);
  mkdirSync(parent, { recursive: true });
  assertOutsideWorkTree(absolute);
  const pdf = sampleDocumentPdf(scenarioDocument(scenario));
  writeFileSync(absolute, pdf.bytes, { mode: 0o600 });
  chmodSync(absolute, 0o600);
  return {
    path: absolute,
    bytes: pdf.bytes.byteLength,
    sha256: await sha256Hex(pdf.bytes),
    scenario,
  };
}
