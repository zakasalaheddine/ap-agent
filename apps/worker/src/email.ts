import PostalMime from "postal-mime";
import { emailAuthOk, parseFromAddress, selectAttachment, senderAllowed } from "@apagent/core";
import { intakeDocument, type RunnerDeps } from "./runner.js";

export type InboundEmail = {
  from: string;
  to: string;
  headers: Headers;
  raw: ReadableStream<Uint8Array> | ArrayBuffer;
  rawSize: number;
  setReject(reason: string): void;
};

export async function handleEmail(
  message: InboundEmail,
  options: {
    allowlist: readonly string[];
    requireAuth: boolean;
    runner: RunnerDeps;
    executionMode: "inline" | "workflow";
    startWorkflow?: (invoiceId: string) => Promise<void>;
    recordRejection?: (reason: string) => Promise<void>;
  },
): Promise<void> {
  const sender = parseFromAddress(message.from);
  if (!senderAllowed(message.from, options.allowlist)) {
    await options.recordRejection?.("sender_not_allowed");
    message.setReject("rejected by policy");
    return;
  }
  const auth = message.headers.get("authentication-results");
  if (options.requireAuth && !emailAuthOk(auth)) {
    await options.recordRejection?.("email_auth_failed");
    message.setReject("rejected by policy");
    return;
  }
  if (message.rawSize > 25 * 1024 * 1024) {
    message.setReject("message too large");
    return;
  }
  const raw = message.raw instanceof ArrayBuffer ? message.raw : await new Response(message.raw).arrayBuffer();
  const parsed = await PostalMime.parse(raw);
  const files = (parsed.attachments ?? []).map((attachment) => ({
    filename: attachment.filename ?? "attachment",
    mimeType: attachment.mimeType || "application/octet-stream",
    content: toBytes(attachment.content),
  }));
  const choice = selectAttachment(files);
  if (!choice.ok) {
    await options.recordRejection?.("no_invoice_attachment");
    message.setReject("rejected by policy");
    return;
  }
  const file = files[choice.index];
  if (!file) {
    message.setReject("rejected by policy");
    return;
  }
  await intakeDocument(options.runner, {
    bytes: file.content,
    filename: file.filename,
    contentType: file.mimeType,
    source: "email",
    submitter: sender,
    messageId: message.headers.get("message-id"),
    executionMode: options.executionMode,
    ignoredAttachments: choice.ignored,
    startWorkflow: options.startWorkflow,
  });
}

function toBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === "string") return new TextEncoder().encode(content);
  if (content instanceof Uint8Array) return content;
  return new Uint8Array(content);
}
