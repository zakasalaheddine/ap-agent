export function timingSafeEqual(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const length = Math.max(a.length, b.length);
  let mismatch = a.length === b.length ? 0 : 1;
  for (let index = 0; index < length; index += 1) {
    mismatch |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return mismatch === 0;
}

export async function signIntakeRequest(secret: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type SignatureFailure = "missing_secret" | "missing_headers" | "stale" | "bad_signature";

export async function verifyIntakeSignature(input: {
  secret: string | undefined;
  timestamp: string | null;
  signature: string | null;
  body: string;
  nowSeconds: number;
  toleranceSeconds?: number;
}): Promise<{ ok: true } | { ok: false; reason: SignatureFailure }> {
  if (!input.secret || input.secret.length < 16) {
    return { ok: false, reason: "missing_secret" };
  }
  if (!input.timestamp || !input.signature) {
    return { ok: false, reason: "missing_headers" };
  }
  if (!/^\d{10}$/.test(input.timestamp) || !/^[0-9a-f]{64}$/i.test(input.signature)) {
    return { ok: false, reason: "bad_signature" };
  }
  const skew = Math.abs(input.nowSeconds - Number(input.timestamp));
  if (skew > (input.toleranceSeconds ?? 300)) {
    return { ok: false, reason: "stale" };
  }
  const expected = await signIntakeRequest(input.secret, input.timestamp, input.body);
  if (!timingSafeEqual(expected, input.signature.toLowerCase())) {
    return { ok: false, reason: "bad_signature" };
  }
  return { ok: true };
}
