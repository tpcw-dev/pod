import { z } from "zod";
import { activeSchedule } from "../config/schedule.ts";
import { openLaunches, onHost } from "../dispatch/quota.ts";
import { LaunchRequest } from "../dispatch/run-worktree.ts";
import type { Json } from "../domain/json.ts";
import type { Outcome } from "../domain/outcome.ts";
import { planHost } from "../plan/host.ts";
import { launchKeys, readPlan } from "../plan/plan.ts";
import type { Repo } from "../ports/db.ts";
import { recordAttentionDrains } from "../run/attention-pause.ts";
import {
  launchAttempt,
  manualSubject,
  runLaunch,
  type LaunchResult,
} from "../run/launch.ts";
import type { OperatePorts } from "./ports.ts";
import type { StepContext, StepResult } from "./tick.ts";
import { tickEvents } from "./triggers.ts";

/** Host-wide refusals: the loop stops, and the next tick tries again with no hold. */
const stopCodes = new Set([
  "attention_paused",
  "quota_exhausted",
  "config_missing",
]);

const Refused = z.looseObject({ story: z.string(), code: z.string() });

const Pending = z.looseObject({ request: LaunchRequest });

/** The tick launches this host left pending, each with the subject it was claimed under. */
async function pendingTickLaunches(
  repo: Repo,
  host: string,
): Promise<LaunchRequest[]> {
  return onHost(await openLaunches(repo), host)
    .filter((row) => row.intent === "tick" && row.status === "pending")
    .sort((a, b) => a.op_key.localeCompare(b.op_key))
    .flatMap((row) => {
      const request = Pending.safeParse(row.result_ref).data?.request;
      return request === undefined || request.subject === manualSubject
        ? []
        : [request];
    });
}

async function heldByRefusal(
  repo: Repo,
  host: string,
  now: Date,
): Promise<Set<string>> {
  const holdMinutes =
    (await activeSchedule(repo, host))?.value.hold_minutes ?? 0;
  const since = now.getTime() - holdMinutes * 60_000;
  const held = new Set<string>();
  for (const tick of await tickEvents(repo, host)) {
    if (tick.ts.getTime() <= since) continue;
    for (const entry of tick.payload.refuse) {
      const refused = Refused.safeParse(entry).data;
      if (refused !== undefined && !stopCodes.has(refused.code))
        held.add(refused.story);
    }
  }
  return held;
}

export async function launchStep(
  ports: OperatePorts,
  ctx: Pick<StepContext, "db" | "host" | "actor" | "now">,
): Promise<StepResult> {
  const { db } = ctx;
  const plan = await planHost(db, ctx.host, ctx.now);
  if (!plan.ok)
    return {
      result: "failed",
      detail: { code: plan.refusal.code, message: plan.refusal.message },
    };
  const drains = await recordAttentionDrains(db, {
    host: ctx.host,
    timezone: plan.timezone,
    actor: ctx.actor,
    now: ctx.now,
  });
  const launch: Json[] = [];
  const refuse: Json[] = [];
  const attempt = (story: string, subject: string) =>
    runLaunch(
      db,
      {
        orca: ports.orca,
        tracker: ports.tracker,
        docs: ports.docs,
        log: ports.log,
      },
      {
        story,
        host: ctx.host,
        provider: ports.provider,
        seats: {},
        subject,
        coordinator: ctx.actor,
        command: `pod tick --host ${ctx.host}`,
        now: () => ctx.now,
      },
    );
  const settle = (story: string, outcome: Outcome<LaunchResult>): boolean => {
    if (outcome.ok) {
      launch.push({
        story,
        run_id: outcome.result.run_id,
        op_key: outcome.result.op_key,
        dispatch_id: outcome.result.dispatch.dispatch_id,
        replayed: outcome.result.replayed,
      });
      return false;
    }
    refuse.push({
      story,
      code: outcome.refusal.code,
      message: outcome.refusal.message,
    });
    return stopCodes.has(outcome.refusal.code);
  };
  const done = (): StepResult => ({
    result: "ok",
    detail: { drains, launched: launch.length, refused: refuse.length },
    launch,
    refuse,
  });

  const resumed = new Set<string>();
  for (const request of await pendingTickLaunches(db, ctx.host)) {
    resumed.add(request.story);
    if (settle(request.story, await attempt(request.story, request.subject)))
      return done();
  }

  const live = await readPlan(db, {
    host: ctx.host,
    now: ctx.now,
    sources: { tracker: ports.tracker, docs: ports.docs },
  });
  if (!live.ok)
    return {
      result: "failed",
      detail: { code: live.refusal.code, message: live.refusal.message },
      launch,
      refuse,
    };
  const subject = `day:${plan.day}`;
  const held = await heldByRefusal(db, ctx.host, ctx.now);
  for (const key of launchKeys(live)) {
    if (resumed.has(key) || held.has(key)) continue;
    const { operation: prior } = await launchAttempt(
      db,
      ctx.host,
      subject,
      key,
    );
    if (prior !== null && prior.status !== "pending") continue;
    const story = await db.getStory(ports.provider, key);
    if (prior === null && story?.run_id != null) continue;
    if (settle(key, await attempt(key, subject))) break;
  }
  return done();
}
