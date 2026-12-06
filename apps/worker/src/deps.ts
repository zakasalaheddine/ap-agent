import {
  DEFAULT_SETTINGS,
  ExtractionError,
  assertNotProductionQuickBooks,
  createClaudeExtractor,
  createQboProvider,
  createSyntheticExtractor,
  refreshQboAccessToken,
  type AccountingProvider,
  type Extractor,
} from "@apagent/core";
import type { AppDeps } from "./app.js";
import { createD1MockAccounting, createD1Store } from "./d1.js";
import { createR2ObjectStore } from "./objects.js";
import type { RunnerDeps } from "./runner.js";

export async function buildRunnerDeps(env: Env): Promise<RunnerDeps> {
  assertNotProductionQuickBooks(env.QBO_ENVIRONMENT);
  const store = createD1Store(env.DB);
  const settings = await store.ensureDefaults(DEFAULT_SETTINGS, {
    vendors: env.ACCOUNTING_PROVIDER === "qbo" ? [] : vendorsFromEnv(env.FIXTURE_VENDORS),
  });
  return {
    store,
    objects: createR2ObjectStore(env.INVOICES),
    accounting: await accountingFor(env, store),
    extractor: extractorFor(env),
    settings,
    now: () => new Date(),
  };
}

export async function buildAppDeps(env: Env): Promise<AppDeps> {
  const runner = await buildRunnerDeps(env);
  const executionMode = env.EXECUTION_MODE === "workflow" ? "workflow" : "inline";
  return {
    runner,
    intakeSecret: blankToUndefined(env.INTAKE_HMAC_SECRET),
    reviewToken: blankToUndefined(env.REVIEW_API_TOKEN),
    executionMode,
    providerName: env.ACCOUNTING_PROVIDER === "qbo" ? "qbo" : "mock",
    extractorName: env.EXTRACTOR === "claude" ? "claude" : "synthetic",
    startWorkflow: async (invoiceId) => {
      try {
        await env.INVOICE_WORKFLOW.create({ id: invoiceId, params: { invoiceId } });
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (!/already exists|already_exists|duplicate/i.test(message)) throw error;
      }
    },
    sendApproval: async (input) => {
      const instance = await env.INVOICE_WORKFLOW.get(input.invoiceId);
      await instance.sendEvent({
        type: "approval-decision",
        payload: { decision: input.decision, actor: input.actor, reason: input.reason },
      });
    },
  };
}

function extractorFor(env: Env): Extractor {
  if (env.EXTRACTOR !== "claude") return createSyntheticExtractor();
  if (!env.ANTHROPIC_API_KEY) {
    return {
      name: "claude",
      model: env.ANTHROPIC_MODEL || "claude-haiku-4-5",
      async extract() {
        throw new ExtractionError("ANTHROPIC_API_KEY is not set", false);
      },
    };
  }
  return createClaudeExtractor({ apiKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL || "claude-haiku-4-5" });
}

async function accountingFor(env: Env, store: ReturnType<typeof createD1Store>): Promise<AccountingProvider> {
  if (env.ACCOUNTING_PROVIDER !== "qbo") {
    return createD1MockAccounting(env.DB);
  }
  const realmId = env.QBO_REALM_ID;
  if (!realmId) throw new Error("QBO_REALM_ID is not set");
  let accessToken = blankToUndefined(env.QBO_ACCESS_TOKEN);
  if (!accessToken && env.QBO_CLIENT_ID && env.QBO_CLIENT_SECRET && env.QBO_REFRESH_TOKEN) {
    const stored = await store.getOauth("qbo");
    const refreshed = await refreshQboAccessToken({
      clientId: env.QBO_CLIENT_ID,
      clientSecret: env.QBO_CLIENT_SECRET,
      refreshToken: stored?.refreshToken || env.QBO_REFRESH_TOKEN,
    });
    accessToken = refreshed.accessToken;
    const now = new Date();
    await store.saveOauth({
      provider: "qbo",
      refreshToken: refreshed.refreshToken,
      accessToken: refreshed.accessToken,
      accessExpiresAt: new Date(now.getTime() + refreshed.expiresIn * 1000).toISOString(),
      now: now.toISOString(),
    });
  }
  if (!accessToken) throw new Error("QBO_ACCESS_TOKEN is not set");
  return createQboProvider({ realmId, accessToken });
}

function vendorsFromEnv(raw: string | undefined): { id: string; displayName: string; email: string | null }[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as { id?: unknown; displayName?: unknown; email?: unknown };
    if (typeof row.id !== "string" || typeof row.displayName !== "string") return [];
    return [{ id: row.id, displayName: row.displayName, email: typeof row.email === "string" ? row.email : null }];
  });
}

function blankToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
