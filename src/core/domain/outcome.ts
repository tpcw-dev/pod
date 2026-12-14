import { z } from "zod";

export const RefusalCode = z.enum([
  "schema_invalid",
  "selector_none",
  "selector_conflict",
  "selector_many",
  "revision_not_found",
  "owner_generation_stale",
  "duplicate_op",
  "drained",
  "task_not_ready",
  "quota_exhausted",
  "role_unfilled",
  "reviewer_not_independent",
  "launch_unknown",
  "release_refused",
  "takeover_unsafe",
  "story_not_found",
  "receipt_stale_sha",
  "receipt_no_deploy",
  "receipt_unverified_source",
  "receipt_keeper_is_decision_seat",
  "config_invalid",
  "decision_not_gate",
  "decision_denied",
  "decision_budget_exhausted",
  "gate_lift_refused",
  "deploy_revision_mismatch",
  "deploy_not_waiting",
  "activation_needs_person",
  "owed_work",
  "unanswered_question",
  "needs_file",
  "tracker_unconfirmed",
  "story_canceled",
  "open_pr",
  "wrong_host",
  "learning_kind_unknown",
  "learning_match_ambiguous",
  "retro_not_due",
  "not_coordinator",
  "ruling_exists",
  "not_held",
  "not_marked",
  "outbox_not_found",
  "outbox_not_parked",
  "tracker_partial",
  "revision_conflict",
  "config_missing",
  "usage_hold",
  "attention_paused",
  "usage",
  "failed",
  "points_invalid",
  "split_required",
  "proposal_invalid",
  "gates_empty",
  "needs_groom",
]);
export type RefusalCode = z.infer<typeof RefusalCode>;

export interface Refusal {
  code: RefusalCode;
  message: string;
  nextSteps: string[];
}

export type Refused = { ok: false; refusal: Refusal };

export type Checked<T> = { ok: true; result: T; orca: string } | Refused;

export type Outcome<T> =
  | { ok: true; result: T; opKey: string; orca: string }
  | { ok: false; refusal: Refusal };

export function refuse(
  code: RefusalCode,
  message: string,
  nextSteps: string[],
): { ok: false; refusal: Refusal } {
  return { ok: false, refusal: { code, message, nextSteps } };
}
