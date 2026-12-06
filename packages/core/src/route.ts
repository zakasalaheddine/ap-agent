import type { DuplicateCheck } from "./duplicates.js";
import { majorUnitsToCents, type Settings } from "./settings.js";
import type { ValidatedInvoice } from "./validate.js";
import type { VendorMatch } from "./vendor.js";

export type RouteName = "auto" | "approval" | "exception";
export type DecisionStatus = "ready_to_post" | "pending_approval" | "exception" | "duplicate";

export type RouteDecision = {
  route: RouteName;
  status: DecisionStatus;
  issues: ValidatedInvoice["issues"];
};

export function decideRoute(input: {
  validated: ValidatedInvoice;
  vendorMatch: VendorMatch | null;
  duplicate: DuplicateCheck;
  settings: Settings;
}): RouteDecision {
  const issues = [...input.validated.issues];
  if (input.duplicate.fileHash) {
    issues.push({
      code: "file_hash_duplicate",
      severity: "error",
      message: `Same file as invoice ${input.duplicate.fileHash.id}`,
    });
  } else if (input.duplicate.exactKey) {
    issues.push({
      code: "duplicate_invoice",
      severity: "error",
      message: `Vendor and invoice number match ${input.duplicate.exactKey.id}`,
    });
  } else if (input.duplicate.near) {
    issues.push({
      code: "possible_duplicate",
      severity: "warning",
      message: `Same vendor and amount near ${input.duplicate.near.id}`,
    });
  }

  const hasIdentityError = issues.some((issue) => issue.severity === "error");
  if (!hasIdentityError && input.vendorMatch) {
    if (input.vendorMatch.band === "confirm" && input.vendorMatch.vendor) {
      issues.push({
        code: "vendor_needs_confirmation",
        severity: "warning",
        message: `Did you mean ${input.vendorMatch.vendor.displayName}?`,
      });
    } else if (input.vendorMatch.band === "none" && input.settings.newVendorNeedsApproval) {
      issues.push({
        code: "new_vendor",
        severity: "warning",
        message: "Vendor is not on file and needs approval",
      });
    } else if (input.vendorMatch.band === "none") {
      issues.push({
        code: "new_vendor_auto_create",
        severity: "info",
        message: "Vendor will be created on post",
      });
    }
  }

  if (
    !issues.some((issue) => issue.severity === "error") &&
    input.validated.confidence !== null &&
    input.validated.confidence < input.settings.minConfidence
  ) {
    issues.push({
      code: "low_confidence",
      severity: "warning",
      message: `Confidence ${input.validated.confidence} is below ${input.settings.minConfidence}`,
    });
  }

  if (!issues.some((issue) => issue.severity === "error") && input.validated.totalCents !== null) {
    const limit = majorUnitsToCents(input.settings.autoApproveLimit);
    if (input.validated.totalCents >= limit) {
      issues.push({
        code: "over_auto_approve_limit",
        severity: "warning",
        message: `Total meets or exceeds the auto-approve limit of ${input.settings.autoApproveLimit} ${input.settings.homeCurrency}`,
      });
    }
  }

  if (issues.some((issue) => issue.code === "file_hash_duplicate" || issue.code === "duplicate_invoice")) {
    return { route: "exception", status: "duplicate", issues };
  }
  if (issues.some((issue) => issue.severity === "error")) {
    return { route: "exception", status: "exception", issues };
  }
  if (issues.some((issue) => issue.severity === "warning")) {
    return { route: "approval", status: "pending_approval", issues };
  }
  return { route: "auto", status: "ready_to_post", issues };
}
