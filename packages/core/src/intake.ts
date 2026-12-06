const PDF = "application/pdf";
const IMAGES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function parseFromAddress(from: string): string | null {
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(from);
  const raw = (angle?.[1] ?? from).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) return null;
  return raw;
}

/** Empty allow-list fails closed: nobody is accepted. */
export function senderAllowed(from: string, allowlist: readonly string[]): boolean {
  const parsed = parseFromAddress(from);
  if (!parsed || allowlist.length === 0) return false;
  return allowlist.some((entry) => parseFromAddress(entry) === parsed || entry.trim().toLowerCase() === parsed);
}

export function emailAuthOk(authenticationResults: string | null | undefined): boolean {
  if (!authenticationResults) return false;
  const spf = /spf=(pass|fail|neutral|softfail|none|temperror|permerror)/i.exec(authenticationResults);
  const dkim = /dkim=(pass|fail|neutral|softfail|none|temperror|permerror)/i.exec(authenticationResults);
  return spf?.[1]?.toLowerCase() === "pass" && dkim?.[1]?.toLowerCase() === "pass";
}

export type AttachmentChoice =
  | { ok: true; index: number; kind: "pdf" | "image"; ignored: number }
  | { ok: false; reason: "no_invoice_attachment" };

export function selectAttachment(
  files: readonly { mimeType: string }[],
): AttachmentChoice {
  const pdf = files.findIndex((file) => file.mimeType.toLowerCase() === PDF);
  if (pdf >= 0) {
    return { ok: true, index: pdf, kind: "pdf", ignored: Math.max(0, files.length - 1) };
  }
  const image = files.findIndex((file) => IMAGES.has(file.mimeType.toLowerCase()));
  if (image >= 0) {
    return { ok: true, index: image, kind: "image", ignored: Math.max(0, files.length - 1) };
  }
  return { ok: false, reason: "no_invoice_attachment" };
}
