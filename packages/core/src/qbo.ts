import {
  type AccountingBill,
  type AccountingProvider,
  type AccountingVendor,
  type AttachmentInput,
  type CreateBillInput,
  ProviderHttpError,
} from "./accounting.js";
import { centsToJsonNumber } from "./money.js";

const SANDBOX_BASE = "https://sandbox-quickbooks.api.intuit.com";
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";

export type QboConfig = {
  realmId: string;
  accessToken: string;
  minorVersion?: string;
  fetch?: typeof fetch;
};

type QboVendorRow = {
  Id?: string;
  DisplayName?: string;
  PrimaryEmailAddr?: { Address?: string };
};

type QboBillRow = {
  Id?: string;
  DocNumber?: string;
  TxnDate?: string;
  TotalAmt?: number;
  VendorRef?: { value?: string };
};

function assertSandboxRealm(realmId: string): void {
  if (!/^[A-Za-z0-9]+$/.test(realmId)) {
    throw new Error("QBO realm id is missing or unsafe");
  }
}

function qboEscape(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function readFault(response: Response): Promise<string> {
  const text = await response.text();
  try {
    const body = JSON.parse(text) as { Fault?: { Error?: { Message?: string; code?: string }[] } };
    const first = body.Fault?.Error?.[0];
    if (first?.Message) return `${response.status} ${first.code ?? ""} ${first.Message}`.trim();
  } catch {
    // fall through
  }
  return `${response.status} quickbooks request failed`;
}

export function createQboProvider(config: QboConfig): AccountingProvider {
  assertSandboxRealm(config.realmId);
  const fetchImpl = config.fetch ?? fetch;
  const minor = config.minorVersion ?? "75";
  const base = `${SANDBOX_BASE}/v3/company/${config.realmId}`;

  async function request(path: string, init: RequestInit): Promise<unknown> {
    const response = await fetchImpl(`${base}${path}${path.includes("?") ? "&" : "?"}minorversion=${minor}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${config.accessToken}`,
        Accept: "application/json",
        ...(init.headers ?? {}),
      },
    });
    if (!response.ok) {
      throw new ProviderHttpError(response.status, await readFault(response));
    }
    if (response.status === 204) return {};
    return response.json() as Promise<unknown>;
  }

  async function query(statement: string): Promise<Record<string, unknown>> {
    const data = await request(`/query?query=${encodeURIComponent(statement)}`, { method: "GET" });
    return (data ?? {}) as Record<string, unknown>;
  }

  return {
    name: "qbo",
    async listVendors() {
      const vendors: AccountingVendor[] = [];
      let start = 1;
      for (let page = 0; page < 20; page += 1) {
        const data = await query(`select * from Vendor startposition ${start} maxresults 1000`);
        const response = data.QueryResponse as { Vendor?: QboVendorRow[] } | undefined;
        const batch = response?.Vendor ?? [];
        for (const row of batch) {
          if (!row.Id || !row.DisplayName) continue;
          vendors.push({
            id: row.Id,
            displayName: row.DisplayName,
            email: row.PrimaryEmailAddr?.Address ?? null,
          });
        }
        if (batch.length < 1000) break;
        start += 1000;
      }
      return vendors;
    },
    async createVendor(input) {
      const data = (await request("/vendor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          DisplayName: input.displayName,
          PrimaryEmailAddr: input.email ? { Address: input.email } : undefined,
        }),
      })) as { Vendor?: QboVendorRow };
      const row = data.Vendor;
      if (!row?.Id || !row.DisplayName) {
        throw new ProviderHttpError(502, "quickbooks vendor response was incomplete");
      }
      return { id: row.Id, displayName: row.DisplayName, email: row.PrimaryEmailAddr?.Address ?? null };
    },
    async findBill(billQuery) {
      const statement = `select * from Bill where VendorRef = '${qboEscape(billQuery.vendorId)}' and TxnDate = '${qboEscape(billQuery.txnDate)}' maxresults 100`;
      const data = await query(statement);
      const response = data.QueryResponse as { Bill?: QboBillRow[] } | undefined;
      const rows = response?.Bill ?? [];
      const match = rows.find((row) => {
        if (typeof row.TotalAmt !== "number" || !row.Id) return false;
        const cents = Math.round(row.TotalAmt * 100);
        return Math.abs(cents - billQuery.totalCents) <= 1;
      });
      if (!match?.Id) return null;
      return {
        id: match.Id,
        vendorId: match.VendorRef?.value ?? billQuery.vendorId,
        docNumber: match.DocNumber ?? null,
        txnDate: match.TxnDate ?? billQuery.txnDate,
        totalCents: typeof match.TotalAmt === "number" ? Math.round(match.TotalAmt * 100) : billQuery.totalCents,
        idempotencyKey: "",
      };
    },
    async createBill(input: CreateBillInput, options: { idempotencyKey: string }): Promise<AccountingBill> {
      if (input.lines.some((line) => line.accountId.startsWith("local:"))) {
        throw new ProviderHttpError(400, "account map still uses local placeholders; set QuickBooks account ids");
      }
      const data = (await request(`/bill?requestid=${encodeURIComponent(options.idempotencyKey)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          VendorRef: { value: input.vendorId },
          TxnDate: input.txnDate,
          DueDate: input.dueDate,
          DocNumber: input.docNumber,
          PrivateNote: input.privateNote,
          CurrencyRef: { value: input.currency },
          Line: input.lines.map((line) => ({
            DetailType: "AccountBasedExpenseLineDetail",
            Amount: centsToJsonNumber(line.amountCents),
            Description: line.description,
            AccountBasedExpenseLineDetail: { AccountRef: { value: line.accountId } },
          })),
        }),
      })) as { Bill?: QboBillRow };
      const row = data.Bill;
      if (!row?.Id) throw new ProviderHttpError(502, "quickbooks bill response was incomplete");
      return {
        id: row.Id,
        vendorId: input.vendorId,
        docNumber: row.DocNumber ?? input.docNumber,
        txnDate: row.TxnDate ?? input.txnDate,
        totalCents: input.totalCents,
        idempotencyKey: options.idempotencyKey,
      };
    },
    async attachFile(billId: string, file: AttachmentInput) {
      const boundary = `apagent${crypto.randomUUID().replace(/-/g, "")}`;
      const metadata = {
        AttachableRef: [{ EntityRef: { type: "Bill", value: billId }, IncludeOnSend: false }],
        FileName: file.filename,
        ContentType: file.contentType,
      };
      const body = buildMultipart(boundary, metadata, file);
      const payload = new Uint8Array(body.byteLength);
      payload.set(body);
      const data = (await request("/upload", {
        method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body: payload.buffer,
      })) as { AttachableResponse?: { Attachable?: { Id?: string } }[] };
      const id = data.AttachableResponse?.[0]?.Attachable?.Id;
      if (!id) throw new ProviderHttpError(502, "quickbooks attachment response was incomplete");
      return { id };
    },
  };
}

function buildMultipart(
  boundary: string,
  metadata: unknown,
  file: AttachmentInput,
): Uint8Array {
  const encoder = new TextEncoder();
  const filename = file.filename.replace(/["\r\n]/g, "");
  const head = encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="file_metadata_01"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file_content_01"; filename="${filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + file.bytes.length + tail.length);
  body.set(head, 0);
  body.set(file.bytes, head.length);
  body.set(tail, head.length + file.bytes.length);
  return body;
}

export async function refreshQboAccessToken(input: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetch?: typeof fetch;
}): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  const fetchImpl = input.fetch ?? fetch;
  const basic = btoa(`${input.clientId}:${input.clientSecret}`);
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
    }),
  });
  if (!response.ok) {
    throw new ProviderHttpError(response.status, "quickbooks token refresh failed");
  }
  const body = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!body.access_token || !body.refresh_token) {
    throw new ProviderHttpError(502, "quickbooks token response was incomplete");
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresIn: body.expires_in ?? 3600,
  };
}

export function qboSandboxHost(): string {
  return SANDBOX_BASE;
}

export function assertNotProductionQuickBooks(environment: string | undefined): void {
  if (environment && environment !== "sandbox") {
    throw new Error("QuickBooks production is disabled. QBO_ENVIRONMENT must be sandbox.");
  }
}
