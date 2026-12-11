import { canonicalJson } from "../config/canonical-json.ts";
import { noSingleActive, singleActive } from "../config/active.ts";
import { activeGroom, groomStages, parseGroom, type GroomValue } from "../config/groom.ts";
import { activeProfile } from "../config/policy.ts";
import type { Revision } from "../domain/config.ts";
import { Json } from "../domain/json.ts";
import type { Size } from "../domain/ledger.ts";
import { refuse, type Refused } from "../domain/outcome.ts";
import { derivedOpKey } from "../ledger/op-key.ts";
import type { ReceiptLog } from "../ledger/receipts.ts";
import type { Db } from "../ports/db.ts";
import type { RepoReader } from "../ports/repo-reader.ts";
import type { StoryRef, TrackerPort, TrackerStory } from "../ports/tracker.ts";
import { activeProcesses } from "../process/active.ts";
import { selectProcess, type ActiveProcess } from "../process/select.ts";
import { commentPayload, drainOutbox } from "../tracker/outbox.ts";
import {
  adjustmentSnap,
  crossMessage,
  groomLockKey,
  GroomRecheck,
  newestAdjustmentId,
  pendingCross,
  readAdjustment,
  recheckGroom,
  unsettledCrossings,
} from "./adjusted.ts";
import {
  gateRows,
  gateTriples,
  resolveGates,
  sourceText,
  type GateChain,
  type ProposedGate,
} from "./gates.ts";
import {
  overlapLine,
  overlapsOf,
  unreadLine,
  type Overlap,
  type OverlapUnread,
} from "./overlap.ts";
import { routeLine, routeOf, type Route } from "./route.ts";
import {
  checkProposal,
  countersOf,
  defaultPoints,
  prove,
  provedLine,
  type Counters,
  type Proof,
} from "./proves.ts";

export const neverLaunched = "never_launched";
export const proposalHeading = "pod: groom proposal";

export interface ProposeInput {
  story: StoryRef;
  stage: string | null;
  points: number | null;
  reason: string | null;
  repo: string;
  sha: string;
  ref: string;
  date: string;
  functions: readonly string[];
  asserts: readonly string[];
  checks: readonly string[];
  files: readonly string[];
  timeoutMs: number;
  host: string;
  actor: string;
  command: string;
  project?: string | null;
  now: () => Date;
}

export type RecordedGate = Omit<ProposedGate, "source"> & { source: string };

export interface GroomProposal {
  story: { provider: string; external_id: string; title: string };
  stage: string;
  points: number;
  proposed: boolean;
  reason: string;
  size: Size;
  kickoff: string;
  groom_revision: string;
  ref: string;
  sha: string;
  date: string;
  counters: Counters;
  sites: Proof["sites"];
  asserting: Proof["asserting"];
  helpers: Proof["helpers"];
  checks: Proof["checks"];
  paths: Proof["paths"];
  proved: string;
  body: string;
  op_key: string;
  recorded: boolean;
  delivered: { acked: number; failed: number };
  gates: RecordedGate[];
  route: Route;
  overlap: Overlap[];
  overlap_unread: OverlapUnread[];
  adjusted: string[];
}

export async function activeGroomRevision(
  db: Db,
): Promise<{ id: string; groom: GroomValue } | null> {
  const id = (await db.getActivation(activeGroom))?.revision_id ?? null;
  const revision = id === null ? null : await db.getRevision(id);
  return revision === null
    ? null
    : { id: revision.id, groom: parseGroom(revision.value) };
}

interface Kickoff {
  kickoff: string;
  process: Revision;
}

function selectorRefusal(
  code: string,
  stage: string,
  size: Size,
): Refused {
  return refuse(
    code === "selector_many" ? "selector_many" : "selector_none",
    `no single active process Revision fits stage ${stage} and size ${size}`,
    ["leave exactly one active process Revision whose selector fits"],
  );
}

async function revisionOf(db: Db, active: ActiveProcess): Promise<Revision> {
  const revision = await db.getRevision(active.revisionId);
  if (revision === null)
    throw new Error(`process Revision ${active.revisionId} vanished`);
  return revision;
}

async function kickoffOf(
  db: Db,
  groom: GroomValue,
  stage: string,
  points: number,
  size: Size,
): Promise<Kickoff | Refused> {
  const tier = groom.tiers[String(points)] ?? neverLaunched;
  const activations = await activeProcesses(db);
  if (stage === "impl" && tier !== neverLaunched) {
    const named = activations.filter((active) => active.name === tier);
    const [only] = named;
    if (only === undefined)
      return refuse(
        "selector_none",
        `no active process Revision is named ${tier}, the groom tier for ${points} points`,
        [`activate a process Revision named ${tier}`],
      );
    if (named.length > 1)
      return refuse(
        "selector_many",
        `${named.length} active process Revisions are named ${tier}`,
        ["leave one active process Revision of that name"],
      );
    return {
      kickoff: `${only.name}@${only.rev}`,
      process: await revisionOf(db, only),
    };
  }
  const selected = selectProcess({
    stage,
    size,
    kickoffLine: null,
    cliProcess: null,
    activations,
    named: null,
  });
  if (!selected.ok) return selectorRefusal(selected.code, stage, size);
  const found = activations.find(
    (active) => active.revisionId === selected.revisionId,
  );
  if (found === undefined)
    throw new Error(`selected process ${selected.revisionId} is not active`);
  return {
    kickoff: stage === "impl" ? neverLaunched : `${found.name}@${found.rev}`,
    process: await revisionOf(db, found),
  };
}

async function chainOf(
  tracker: TrackerPort,
  story: TrackerStory,
  command: string,
): Promise<{ ok: true; chain: GateChain[] } | Refused> {
  const chain: GateChain[] = [
    { ref: story.ref, description: story.description },
  ];
  const read = new Set([`${story.ref.provider}:${story.ref.external_id}`]);
  let parent = story.parent;
  while (parent !== null && chain.length < 3) {
    const key = `${parent.provider}:${parent.external_id}`;
    if (read.has(key)) break;
    read.add(key);
    const got = await tracker.readStory(parent);
    if (!got.ok)
      return refuse(
        "failed",
        `tracker read of story:${parent.external_id} failed: ${got.error ?? "no reply"}`,
        [command],
      );
    if (got.result === null) break;
    chain.push({ ref: got.result.ref, description: got.result.description });
    parent = got.result.parent;
  }
  return { ok: true, chain };
}

function gatesTable(gates: readonly ProposedGate[]): string[] {
  return [
    "Gates:",
    "| Gate | Type | Gatekeeper | Status |",
    "| -- | -- | -- | -- |",
    ...gates.map(
      (gate) =>
        `| ${gate.gate} | ${gate.type ?? "-"} | ${gate.keeper ?? "-"} | pending |`,
    ),
  ];
}

export function noActiveGroom(): Refused {
  return refuse("config_missing", "no groom Revision is active", [
    "pod config apply specs/groom/default.yaml",
  ]);
}

export function proposalBody(proposal: {
  stage: string;
  points: number;
  proposed: boolean;
  size: Size;
  kickoff: string;
  reason: string;
  proved: string;
  gates: readonly ProposedGate[];
  overlap: readonly Overlap[];
}): string {
  return [
    proposalHeading,
    `Stage: ${proposal.stage}`,
    `Points: ${proposal.points}${proposal.proposed ? " (proposed)" : ""}`,
    `Size: ${proposal.size}`,
    `Kickoff: ${proposal.kickoff}`,
    `Reason: ${proposal.reason}`,
    ...gatesTable(proposal.gates),
    proposal.proved,
    ...proposal.overlap.map(overlapLine),
  ].join("\n");
}

async function unconfirmed(
  db: Db,
  opKey: string,
  failed: number,
): Promise<boolean> {
  if (failed > 0) return true;
  return (await db.listOutboxParked()).some((row) => row.op_key === opKey);
}

function needsGroom(message: string, command: string): Refused {
  return refuse("needs_groom", message, [command]);
}

async function readbackOnEntry(
  db: Db,
  tracker: TrackerPort,
  log: ReceiptLog,
  story: TrackerStory,
  snap: Awaited<ReturnType<typeof adjustmentSnap>>,
  input: ProposeInput,
): Promise<{ ok: true; lines: string[] } | Refused> {
  const id = story.ref.external_id;
  const drain = {
    run_id: null,
    generation: 0,
    host: input.host,
    now: input.now,
  };
  const gate = await pendingCross(db, tracker, log, story.ref, drain);
  if (gate.open) {
    const [row] = gate.rows;
    return needsGroom(
      crossMessage(id, row?.before ?? null, row?.after ?? null, gate.rows, ""),
      input.command,
    );
  }
  const adjustment = await readAdjustment(db, story, {
    via: "groom",
    host: input.host,
    now: input.now,
    snap,
    actor: input.actor,
  });
  if (adjustment === null) return { ok: true, lines: [] };
  await drainOutbox(db, tracker, log, { ...drain, op_keys: [adjustment.op_key] });
  if (!adjustment.tier_crossed) return { ok: true, lines: adjustment.lines };
  const open = (await unsettledCrossings(db, story.ref)).filter(
    (row) => row.op_key === adjustment.op_key,
  );
  return needsGroom(
    crossMessage(
      id,
      adjustment.before.points,
      adjustment.after.points,
      open,
      "the adjustment is recorded and the Story is back in Pending-groom",
    ),
    input.command,
  );
}

export async function proposeGroom(
  db: Db,
  tracker: TrackerPort,
  reader: RepoReader,
  log: ReceiptLog,
  input: ProposeInput,
): Promise<{ ok: true; result: GroomProposal } | Refused> {
  const active = await activeGroomRevision(db);
  if (active === null) return noActiveGroom();
  const { groom } = active;
  const projectRef = input.project ?? null;
  const scope = projectRef === null ? "global" : "project";
  const policy = await singleActive(db, "policy", scope, projectRef ?? "");
  if (policy === null) return noSingleActive("policy", scope, projectRef ?? "");
  const profile = activeProfile(policy.value);
  const snap = await adjustmentSnap(db, input.story);
  log.at({ run_id: null, task_id: null, op_key: null });
  const read = await tracker.readStory(input.story);
  if (!read.ok)
    return refuse(
      "failed",
      `tracker read of story:${input.story.external_id} failed: ${read.error ?? "no reply"}`,
      [input.command],
    );
  if (read.result === null)
    return refuse(
      "story_not_found",
      `no Story ${input.story.external_id} in the tracker`,
      ["check the Story id"],
    );
  const story = read.result;
  const entry = await readbackOnEntry(db, tracker, log, story, snap, input);
  if (!entry.ok) return entry;
  const seen = await newestAdjustmentId(db, input.story);
  const stage = input.stage ?? story.stageLabel;
  if (stage === null)
    return refuse(
      "usage",
      `story:${input.story.external_id} has no single stage: label`,
      [`${input.command} --stage <${groomStages.join("|")}>`],
    );
  if (!(groomStages as readonly string[]).includes(stage))
    return refuse("usage", `stage ${stage} is not one of ${groomStages.join(", ")}`, [
      `pass --stage as one of ${groomStages.join(", ")}`,
    ]);
  const proof = await prove(reader, {
    repo: input.repo,
    sha: input.sha,
    ref: input.ref,
    date: input.date,
    under: groom.proves.under,
    functions: input.functions,
    asserts: input.asserts,
    checks: input.checks,
    files: input.files,
    timeoutMs: input.timeoutMs,
  });
  const counters = countersOf(proof);
  const proposed = input.points === null;
  const points =
    input.points ?? defaultPoints(groom, input.files.length, counters.callers);
  const reason =
    input.reason ??
    `default_points: ${input.files.length} paths, ${counters.callers} callers`;
  const proved = provedLine(proof);
  const problem = checkProposal(groom, { points, proved });
  if (problem !== null) return { ok: false, refusal: problem };
  const size = groom.points_to_size[String(points)];
  if (size === undefined)
    return refuse("proposal_invalid", `points_to_size has no size for ${points}`, [
      "fix the groom Revision's points_to_size",
    ]);
  const selected = await kickoffOf(db, groom, stage, points, size);
  if ("ok" in selected) return selected;
  const { kickoff } = selected;
  const chain = await chainOf(tracker, story, input.command);
  if (!chain.ok) return chain;
  const resolved = resolveGates({
    process: selected.process.value,
    policy: policy.value,
    profile,
    chain: chain.chain,
  });
  if (!resolved.ok) return resolved;
  const { gates } = resolved;
  const recordedGates: RecordedGate[] = gates.map((gate) => ({
    ...gate,
    source: sourceText(gate.source),
  }));
  const route = routeOf({ profile, policy: policy.value, story, points });
  const overlaps = await overlapsOf(db, reader, {
    story: input.story,
    repo: input.repo,
    base: input.sha,
    files: input.files,
  });
  const body = proposalBody({
    stage,
    points,
    proposed,
    size,
    kickoff,
    reason,
    proved,
    gates,
    overlap: overlaps.overlap,
  });
  const opKey = derivedOpKey("groom", {
    provider: input.story.provider,
    external_id: input.story.external_id,
    groom_revision: active.id,
    stage,
    points: String(points),
    kickoff,
    reason,
    proved,
    gates: canonicalJson(gateTriples(gates)),
  });
  const payload = {
    story: input.story.external_id,
    provider: input.story.provider,
    groom_revision: active.id,
    stage,
    points,
    proposed,
    reason,
    size,
    kickoff,
    ref: proof.ref,
    sha: proof.sha,
    date: proof.date,
    counters,
    proved,
    gates: recordedGates,
    gate_rows: gateRows(story.description),
  };
  const now = input.now();
  const ref = { provider: input.story.provider, external_id: input.story.external_id };
  let recorded: boolean;
  try {
    recorded = await db.transaction(async (tx) => {
      await tx.lockGroom(groomLockKey(input.story));
      const [crossing] = await unsettledCrossings(tx, input.story);
      if (crossing !== undefined)
        throw new GroomRecheck("cross", "a tier-crossing adjustment was recorded");
      const changed = await recheckGroom(tx, tracker, log, story, seen, {
        skipUngroomed: false,
      });
      if (changed !== null) throw changed;
      const inserted = await tx.insertOperation({
        op_key: opKey,
        intent: "groom",
        owner_generation: 0,
        at: now,
        result_ref: { request: Json.parse(payload) },
      });
      if (!inserted.created) return false;
      await tx.appendEvent({
        type: "groom_proved",
        ts: now,
        host: input.host,
        run_id: null,
        task_id: null,
        dispatch_id: null,
        op_key: opKey,
        payload: Json.parse(payload),
        source: { kind: "command", verb: "groom", actor: input.actor },
      });
      await tx.enqueueOutbox({
        op_key: opKey,
        target: "tracker",
        payload: { kind: "estimate", story: ref, points },
      });
      await tx.enqueueOutbox({
        op_key: opKey,
        target: "tracker",
        payload: commentPayload(ref, body),
      });
      if (route.moved)
        await tx.enqueueOutbox({
          op_key: opKey,
          target: "tracker",
          payload: { kind: "status", story: ref, status: route.status },
        });
      await tx.moveOperation(
        opKey,
        "done",
        Json.parse({ request: payload }),
        now,
      );
      return true;
    });
  } catch (error) {
    if (!(error instanceof GroomRecheck)) throw error;
    if (error.reason === "read")
      return refuse("failed", error.detail, [input.command]);
    return needsGroom(
      `story:${input.story.external_id} changed while the groom ran (${error.reason}: ${error.detail}); nothing was written`,
      input.command,
    );
  }
  const drained = await drainOutbox(db, tracker, log, {
    run_id: null,
    generation: 0,
    host: input.host,
    now: input.now,
    op_keys: [opKey],
  });
  if (await unconfirmed(db, opKey, drained.failed.length))
    return refuse(
      "tracker_unconfirmed",
      `the tracker has not acked the groom proposal for story:${input.story.external_id}: ${drained.failed.map((row) => row.error).join(", ") || "parked"}`,
      [input.command],
    );
  return {
    ok: true,
    result: {
      story: {
        provider: input.story.provider,
        external_id: input.story.external_id,
        title: story.title,
      },
      stage,
      points,
      proposed,
      reason,
      size,
      kickoff,
      groom_revision: active.id,
      ref: proof.ref,
      sha: proof.sha,
      date: proof.date,
      counters,
      sites: proof.sites,
      asserting: proof.asserting,
      helpers: proof.helpers,
      checks: proof.checks,
      paths: proof.paths,
      proved,
      body,
      op_key: opKey,
      recorded,
      delivered: {
        acked: drained.acked.length,
        failed: drained.failed.length,
      },
      gates: recordedGates,
      route,
      overlap: overlaps.overlap,
      overlap_unread: overlaps.unread,
      adjusted: entry.lines,
    },
  };
}

export function groomLines(result: Pick<GroomProposal, "adjusted" | "route" | "overlap" | "overlap_unread">): string[] {
  return [
    ...result.adjusted,
    routeLine(result.route),
    ...result.overlap.map(overlapLine),
    ...result.overlap_unread.map(unreadLine),
  ];
}
