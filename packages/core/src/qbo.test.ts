import { describe, expect, it } from "vitest";
import { buildTextPdf } from "./pdf.js";
import { assertNotProductionQuickBooks, createQboProvider, qboSandboxHost, refreshQboAccessToken } from "./qbo.js";

describe("QuickBooks sandbox provider", () => {
  it("refuses production and posts only to the sandbox host", async () => {
    expect(() => assertNotProductionQuickBooks("production")).toThrow(/sandbox/);
    const calls: { url: string; body: string }[] = [];
    const provider = createQboProvider({
      realmId: "123456789",
      accessToken: "sandbox-access-token",
      fetch: async (input, init) => {
        const url = String(input);
        calls.push({ url, body: typeof init?.body === "string" ? init.body : "" });
        expect(url.startsWith(`${qboSandboxHost()}/`)).toBe(true);
        if (url.includes("/query")) return json({ QueryResponse: { Vendor: [{ Id: "56", DisplayName: "Example Vendor" }] } });
        return json({ Bill: { Id: "100", DocNumber: "DOC-1", TxnDate: "2026-11-26", TotalAmt: 10 } });
      },
    });
    expect((await provider.listVendors())[0]?.displayName).toBe("Example Vendor");
    await expect(
      provider.createBill(
        {
          vendorId: "56",
          txnDate: "2026-11-26",
          dueDate: "2026-12-26",
          docNumber: "DOC-1",
          privateNote: "note",
          currency: "USD",
          totalCents: 1000,
          lines: [{ description: "Item", amountCents: 1000, accountId: "local:placeholder" }],
        },
        { idempotencyKey: "11111111-1111-1111-1111-111111111111" },
      ),
    ).rejects.toThrow(/local placeholders/);
    const bill = await provider.createBill(
      {
        vendorId: "56",
        txnDate: "2026-11-26",
        dueDate: "2026-12-26",
        docNumber: "DOC-1",
        privateNote: "note",
        currency: "USD",
        totalCents: 1000,
        lines: [{ description: "Item", amountCents: 1000, accountId: "70" }],
      },
      { idempotencyKey: "11111111-1111-1111-1111-111111111111" },
    );
    expect(bill.id).toBe("100");
    const create = calls.find((call) => call.url.includes("/bill?"));
    expect(create?.url).toContain("requestid=11111111-1111-1111-1111-111111111111");
    expect(create?.body).toContain('"Amount":10');
  });

  it("escapes queries and uploads the original bytes", async () => {
    const pdf = buildTextPdf(["DOCUMENT_TYPE: invoice"]);
    let upload: Uint8Array | null = null;
    const provider = createQboProvider({
      realmId: "999",
      accessToken: "token",
      fetch: async (input, init) => {
        const url = String(input);
        if (url.includes("/query")) {
          expect(decodeURIComponent(url)).toContain("VendorRef = '56\\' OR \\'1'");
          return json({ QueryResponse: { Bill: [] } });
        }
        const raw = init?.body;
        upload = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw instanceof Uint8Array ? raw : null;
        return json({ AttachableResponse: [{ Attachable: { Id: "att-1" } }] });
      },
    });
    expect(await provider.findBill({ vendorId: "56' OR '1", txnDate: "2026-11-26", totalCents: 100 })).toBeNull();
    expect((await provider.attachFile("100", { filename: "document.pdf", contentType: "application/pdf", bytes: pdf })).id).toBe("att-1");
    expect(new TextDecoder().decode(upload ?? new Uint8Array())).toContain("%PDF-1.4");
  });

  it("refreshes a sandbox token", async () => {
    const result = await refreshQboAccessToken({
      clientId: "client",
      clientSecret: "secret",
      refreshToken: "refresh-token-value",
      fetch: async (input, init) => {
        expect(String(input)).toBe("https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer");
        expect(String(init?.body)).toContain("grant_type=refresh_token");
        return json({ access_token: "access-new", refresh_token: "refresh-new", expires_in: 3600 });
      },
    });
    expect(result.accessToken).toBe("access-new");
  });
});

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}
