import { canonicalJson, sha256Hex } from "@apagent/core";
import { createApp } from "./app.js";
import { buildAppDeps } from "./deps.js";
import { handleEmail } from "./email.js";

export { InvoiceWorkflow } from "./workflow.js";

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    console.log(JSON.stringify({ message: "request", method: request.method, path: url.pathname }));
    try {
      const deps = await buildAppDeps(env);
      return await createApp(deps).fetch(request);
    } catch (error) {
      console.error(JSON.stringify({ message: "request_failed", error: error instanceof Error ? error.message : "unknown" }));
      return Response.json({ error: "unavailable" }, { status: 500 });
    }
  },
  async email(message, env): Promise<void> {
    const deps = await buildAppDeps(env);
    const allowlist = env.INTAKE_SENDER_ALLOWLIST.split(",").map((entry) => entry.trim()).filter(Boolean);
    await handleEmail(message, {
      allowlist,
      requireAuth: env.REQUIRE_EMAIL_AUTH !== "false",
      runner: deps.runner,
      executionMode: deps.executionMode,
      startWorkflow: deps.startWorkflow,
      recordRejection: async (reason) => {
        const payloadJson = canonicalJson({ reason });
        await deps.runner.store.appendEvent({
          invoiceId: null,
          actor: "email",
          action: "email_rejected",
          payloadJson,
          payloadHash: await sha256Hex(payloadJson),
          now: new Date().toISOString(),
        });
      },
    });
  },
} satisfies ExportedHandler<Env>;
