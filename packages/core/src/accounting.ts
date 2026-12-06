export class ProviderHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ProviderHttpError";
  }

  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

export type AccountingVendor = {
  id: string;
  displayName: string;
  email: string | null;
};

export type BillLineDraft = {
  description: string;
  amountCents: number;
  accountId: string;
};

export type CreateBillInput = {
  vendorId: string;
  txnDate: string;
  dueDate: string;
  docNumber: string;
  privateNote: string;
  currency: string;
  lines: BillLineDraft[];
  totalCents: number;
};

export type AccountingBill = {
  id: string;
  vendorId: string;
  docNumber: string | null;
  txnDate: string;
  totalCents: number;
  idempotencyKey: string;
};

export type AttachmentInput = {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
};

export interface AccountingProvider {
  readonly name: "mock" | "qbo";
  listVendors(): Promise<AccountingVendor[]>;
  createVendor(input: { displayName: string; email: string | null }): Promise<AccountingVendor>;
  findBill(query: { vendorId: string; txnDate: string; totalCents: number }): Promise<AccountingBill | null>;
  createBill(input: CreateBillInput, options: { idempotencyKey: string }): Promise<AccountingBill>;
  attachFile(billId: string, file: AttachmentInput): Promise<{ id: string }>;
}

export type AccountingMethod = "listVendors" | "createVendor" | "findBill" | "createBill" | "attachFile";

export type MemoryAccounting = AccountingProvider & {
  bills: AccountingBill[];
  attachments: { id: string; billId: string; filename: string }[];
  failNext(status: number, times: number, method?: AccountingMethod): void;
};

export function createMemoryAccountingProvider(seed: AccountingVendor[] = []): MemoryAccounting {
  const vendors = [...seed];
  const bills: AccountingBill[] = [];
  const attachments: { id: string; billId: string; filename: string }[] = [];
  let failures = 0;
  let failureStatus = 500;
  let failureMethod: AccountingMethod | undefined;
  let sequence = 0;

  async function maybeFail(method: AccountingMethod): Promise<void> {
    if (failures > 0 && (failureMethod === undefined || failureMethod === method)) {
      failures -= 1;
      throw new ProviderHttpError(failureStatus, `synthetic provider failure ${failureStatus}`);
    }
  }

  return {
    name: "mock",
    bills,
    attachments,
    failNext(status: number, times: number, method?: AccountingMethod) {
      failureStatus = status;
      failures = times;
      failureMethod = method;
    },
    async listVendors() {
      await maybeFail("listVendors");
      return vendors.map((vendor) => ({ ...vendor }));
    },
    async createVendor(input) {
      await maybeFail("createVendor");
      const existing = vendors.find((vendor) => vendor.displayName.toLowerCase() === input.displayName.toLowerCase());
      if (existing) return { ...existing };
      sequence += 1;
      const created = { id: `vendor-${sequence}`, displayName: input.displayName, email: input.email };
      vendors.push(created);
      return { ...created };
    },
    async findBill(query) {
      await maybeFail("findBill");
      return (
        bills.find(
          (bill) =>
            bill.vendorId === query.vendorId &&
            bill.txnDate === query.txnDate &&
            Math.abs(bill.totalCents - query.totalCents) <= 1,
        ) ?? null
      );
    },
    async createBill(input, options) {
      await maybeFail("createBill");
      const existing = bills.find((bill) => bill.idempotencyKey === options.idempotencyKey);
      if (existing) return { ...existing };
      sequence += 1;
      const bill: AccountingBill = {
        id: `mock-bill-${sequence}`,
        vendorId: input.vendorId,
        docNumber: input.docNumber,
        txnDate: input.txnDate,
        totalCents: input.totalCents,
        idempotencyKey: options.idempotencyKey,
      };
      bills.push(bill);
      return { ...bill };
    },
    async attachFile(billId, file) {
      await maybeFail("attachFile");
      if (!bills.some((bill) => bill.id === billId)) {
        throw new ProviderHttpError(404, "bill not found");
      }
      sequence += 1;
      const id = `mock-file-${sequence}`;
      attachments.push({ id, billId, filename: file.filename });
      return { id };
    },
  };
}
