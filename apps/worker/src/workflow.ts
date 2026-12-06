import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { buildRunnerDeps } from "./deps.js";
import { runDecide, runExtract, runPost, writeDeadLetter } from "./runner.js";

export type InvoiceWorkflowParams = { invoiceId: string };

const HTTP_RETRY = {
  retries: { limit: 3, delay: "2 seconds", backoff: "exponential" },
  timeout: "2 minutes",
} as const;

const ONCE = { maxAttempts: 1, throwRetryable: true };

export class InvoiceWorkflow extends WorkflowEntrypoint<Env, InvoiceWorkflowParams> {
  override async run(event: WorkflowEvent<InvoiceWorkflowParams>, step: WorkflowStep) {
    const invoiceId = event.payload.invoiceId;
    try {
      const extracted = await step.do("extract", HTTP_RETRY, async () => {
        const deps = await buildRunnerDeps(this.env);
        return runExtract(deps, invoiceId, ONCE);
      });
      if (!extracted.continue) return { status: "stopped" };
    } catch (error) {
      await step.do("dead-letter-extract", async () => {
        const deps = await buildRunnerDeps(this.env);
        await writeDeadLetter(deps, invoiceId, "extract", error, HTTP_RETRY.retries.limit);
      });
      return { status: "dead_letter" };
    }

    const decision = await step.do("decide", HTTP_RETRY, async () => {
      const deps = await buildRunnerDeps(this.env);
      const row = await runDecide(deps, invoiceId, ONCE);
      return {
        status: row.status,
        route: row.route,
        timeoutHours: deps.settings.settings.approvalTimeoutHours,
      };
    });

    if (decision.status === "pending_approval") {
      try {
        const approval = await step.waitForEvent<{ decision: string; actor: string; reason: string | null }>(
          "await-approval",
          { type: "approval-decision", timeout: `${decision.timeoutHours} hours` },
        );
        if (approval.payload.decision !== "approved") return { status: "rejected" };
      } catch (error) {
        console.error(JSON.stringify({ message: "approval_wait_ended", invoiceId, error: error instanceof Error ? error.message : "timeout" }));
        await step.do("approval-timeout", async () => {
          const deps = await buildRunnerDeps(this.env);
          const current = await deps.store.getInvoice(invoiceId);
          if (current?.status === "pending_approval") {
            await deps.store.updateInvoice(
              invoiceId,
              {
                status: "exception",
                route: "exception",
                reasonsJson: JSON.stringify([
                  { code: "approval_timeout", severity: "error", message: "Approval timed out" },
                ]),
              },
              new Date().toISOString(),
            );
          }
        });
        return { status: "exception" };
      }
    }

    if (
      decision.status === "exception" ||
      decision.status === "duplicate" ||
      decision.status === "rejected" ||
      decision.status === "dead_letter"
    ) {
      return { status: decision.status };
    }

    try {
      return await step.do("post", HTTP_RETRY, async () => {
        const deps = await buildRunnerDeps(this.env);
        const row = await runPost(deps, invoiceId, null, ONCE);
        if (row.status === "dead_letter") throw new Error("posting needs another attempt");
        return { status: row.status, billId: row.billId };
      });
    } catch (error) {
      await step.do("dead-letter-post", async () => {
        const deps = await buildRunnerDeps(this.env);
        const current = await deps.store.getInvoice(invoiceId);
        if (current && current.status !== "posted") {
          await writeDeadLetter(deps, invoiceId, "post", error, HTTP_RETRY.retries.limit);
        }
      });
      return { status: "dead_letter" };
    }
  }
}
