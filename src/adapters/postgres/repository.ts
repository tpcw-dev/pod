import { z } from "zod";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  gt,
  lt,
  max,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
  Kind,
  Scope,
  type ActivateInput,
  type ActivateResult,
  type Activation,
  type ActivationKey,
  type NewRevision,
  type Revision,
  type Snapshot,
} from "../../core/domain/config.ts";
import {
  countBriefRun,
  measureBriefRun,
  startFallbackOf,
  sumBriefCounters,
  type BriefDispatch,
  type BriefRun,
  type BriefTree,
  type GatesRun,
} from "../../core/domain/brief.ts";
import {
  openStates,
  reasonOf,
  stateText,
  type Decision,
  type DecisionRound,
  type DecisionRow,
} from "../../core/domain/decision.ts";
import { Json } from "../../core/domain/json.ts";
import {
  Adoption,
  Area,
  type Learning,
  type LearningFilter,
  type NewLearning,
  type NewOccurrence,
} from "../../core/domain/learning.ts";
import {
  Activity,
  Coverage,
  EventType,
  StoredTests,
  Intent,
  ModelAttribution,
  OUTBOX_MAX_TRIES,
  OperationStatus,
  ReceiptOutcome,
  RunState,
  Size,
  SyncState,
  statusesMovingTo,
  type Dispatch,
  type EvidenceManifest,
  type Event,
  type GateReceipt,
  type NewGateReceipt,
  type NewEvent,
  type NewOperation,
  type NewOutboxRow,
  type NewUsageObservation,
  type Operation,
  type OutboxRow,
  type Run,
  type Story,
  type StorySync,
  type Task,
  type UsageObservation,
} from "../../core/domain/ledger.ts";
import { TaskState } from "../../core/domain/task-state.ts";
import {
  Attribution,
  RecordCoverage,
  type NewUsageRecord,
  type UsageRecord,
} from "../../core/domain/usage.ts";
import type { BundleResult, Db, Repo } from "../../core/ports/db.ts";
import * as configSchema from "../../db/schema/config.ts";
import { makeDigestRepo } from "./digest-repository.ts";
import * as ledgerSchema from "../../db/schema/ledger.ts";

const { activation, revision, snapshot } = configSchema;
const {
  decision,
  decisionRound,
  dispatch,
  dispatchActivity,
  event,
  evidenceManifest,
  gateReceipt,
  learning,
  learningOccurrence,
  operation,
  outbox,
  run,
  story,
  task,
  usageObservation,
  usageRecord,
} = ledgerSchema;

type Database = PostgresJsDatabase<Record<string, never>>;
type Executor = Pick<
  Database,
  "select" | "selectDistinctOn" | "insert" | "update" | "execute"
>;

function json(value: unknown): Json {
  return Json.parse(value);
}

function jsonOrNull(value: unknown): Json | null {
  return value === null ? null : Json.parse(value);
}

function toRevision(row: typeof revision.$inferSelect): Revision {
  return {
    id: row.id,
    parent: row.parent,
    kind: Kind.parse(row.kind),
    name: row.name,
    schema_version: row.schemaVersion,
    rev: row.rev,
    scope: Scope.parse(row.scope),
    scope_ref: row.scopeRef,
    value: json(row.value),
    actor: row.actor,
    reason: row.reason,
    ticket: row.ticket,
    created_at: row.createdAt,
  };
}

function toActivation(row: typeof activation.$inferSelect): Activation {
  return {
    scope: Scope.parse(row.scope),
    scope_ref: row.scopeRef,
    kind: Kind.parse(row.kind),
    name: row.name,
    revision_id: row.revisionId,
    bundle_id: row.bundleId,
    activated_by: row.activatedBy,
    activated_at: row.activatedAt,
    previous_revision_id: row.previousRevisionId,
  };
}

function toEvent(row: typeof event.$inferSelect): Event {
  return {
    id: row.id,
    type: EventType.parse(row.type),
    ts: row.ts,
    host: row.host,
    run_id: row.runId,
    task_id: row.taskId,
    dispatch_id: row.dispatchId,
    op_key: row.opKey,
    payload: json(row.payload),
    source: json(row.source),
  };
}

function toManifest(
  row: typeof evidenceManifest.$inferSelect,
): EvidenceManifest {
  return {
    id: row.id,
    run_id: row.runId,
    task_id: row.taskId,
    decision_id: row.decisionId,
    parent_id: row.parentId,
    references: json(row.references),
    tests: row.tests === null ? null : StoredTests.parse(row.tests),
    created_at: row.createdAt,
  };
}

function toStory(row: typeof story.$inferSelect): Story {
  return {
    provider: row.provider,
    external_id: row.externalId,
    size: Size.parse(row.size),
    stage: row.stage,
    run_id: row.runId,
    dependencies: json(row.dependencies),
    synced_at: row.syncedAt,
    status: row.status,
    title: row.title,
    kickoff_line: row.kickoffLine,
  };
}

function toRun(row: typeof run.$inferSelect): Run {
  return {
    run_id: row.runId,
    story_provider: row.storyProvider,
    story_external_id: row.storyExternalId,
    host: row.host,
    coordinator: row.coordinator,
    owner_generation: row.ownerGeneration,
    snapshot_hash: row.snapshotHash,
    state: RunState.parse(row.state),
    created_at: row.createdAt,
    coordinator_dispatch_id: row.coordinatorDispatchId,
  };
}

function toTask(row: typeof task.$inferSelect): Task {
  return {
    task_id: row.taskId,
    run_id: row.runId,
    step_id: row.stepId,
    lineage_id: row.lineageId,
    role: row.role,
    deps: json(row.deps),
    spec_revision_id: row.specRevisionId,
    state: TaskState.parse(row.state),
    rework_of: row.reworkOf,
    created_at: row.createdAt,
  };
}

function toDispatch(row: typeof dispatch.$inferSelect): Dispatch {
  return {
    dispatch_id: row.dispatchId,
    task_id: row.taskId,
    decision_id: row.decisionId,
    run_id: row.runId,
    owner_host: row.ownerHost,
    seat: row.seat,
    role: row.role,
    requested_launch: json(row.requestedLaunch),
    effective_launch: jsonOrNull(row.effectiveLaunch),
    model_attribution: ModelAttribution.parse(row.modelAttribution),
    retry_of: row.retryOf,
    op_key: row.opKey,
    settlement: row.settlement,
    terminal_handle: row.terminalHandle,
    created_at: row.createdAt,
    settled_at: row.settledAt,
    activity: Activity.parse(row.activity),
    manifest_id: row.manifestId,
    prompt_bytes: row.promptBytes,
  };
}

function toDecision(row: typeof decision.$inferSelect): DecisionRow {
  return {
    id: row.id,
    run_id: row.runId,
    task_id: row.taskId,
    category: row.category,
    effect: row.effect,
    question: row.question,
    options: json(row.options),
    manifest_id: row.manifestId,
    state: row.state,
    outcome: jsonOrNull(row.outcome),
    reason: row.reason,
    binding: "run",
    budget: json(row.budget),
    spent: json(row.spent),
    supersedes_decision_id: row.supersedesDecisionId,
    adoption: row.adoption,
    adoption_evidence: json(row.adoptionEvidence),
    created_at: row.createdAt,
    closed_at: row.closedAt,
  };
}

function toDecisionRound(
  row: typeof decisionRound.$inferSelect,
): DecisionRound {
  return {
    decision_id: row.decisionId,
    round: row.round,
    decider_dispatch_id: row.deciderDispatchId,
    auditor_dispatch_id: row.auditorDispatchId,
    proposal: json(row.proposal),
    audit: json(row.audit),
    stance: z.enum(["agree", "disagree", "escalate"]).parse(row.stance),
    manifest_id: row.manifestId,
    ts: row.ts,
  };
}

const OutcomeText = z.looseObject({ text: z.string() });

const EvidenceRefs = z.array(z.string()).catch([]);

function toOutbox(row: typeof outbox.$inferSelect): OutboxRow {
  return {
    id: row.id,
    op_key: row.opKey,
    target: "tracker",
    payload: json(row.payload),
    tries: row.tries,
    last_error: row.lastError,
    acked_at: row.ackedAt,
    readback: jsonOrNull(row.readback),
  };
}

function toGateReceipt(row: typeof gateReceipt.$inferSelect): GateReceipt {
  return {
    id: row.id,
    gate_id: row.gateId,
    run_id: row.runId,
    task_id: row.taskId,
    scope: row.scope,
    spec_revision_id: row.specRevisionId,
    candidate_sha: row.candidateSha,
    deployed_revision: row.deployedRevision,
    keeper: row.keeper,
    outcome: ReceiptOutcome.parse(row.outcome),
    source: json(row.source),
    sync_state: SyncState.parse(row.syncState),
    created_at: row.createdAt,
  };
}

function toLearning(
  row: typeof learning.$inferSelect,
  occurrences: number,
): Learning {
  return {
    id: row.id,
    source_story: row.sourceStory,
    evidence_refs: EvidenceRefs.parse(row.evidenceRefs),
    text: row.text,
    adoption: Adoption.parse(row.adoption),
    area: Area.parse(row.area),
    project_id: row.projectId,
    kind: row.kind,
    expected: row.expected,
    theme: row.theme,
    action_story: row.actionStory,
    created_at: row.createdAt,
    adoption_at: row.adoptionAt,
    occurrences,
  };
}

const occurrenceCount = sql<number>`(select count(*)::int from ${learningOccurrence} o where o.learning_id = ${learning}.id)`;

function toUsageObservation(
  row: typeof usageObservation.$inferSelect,
): UsageObservation {
  return {
    id: row.id,
    provider: row.provider,
    seat: row.seat,
    window_start: row.windowStart,
    window_end: row.windowEnd,
    value: row.value,
    coverage: Coverage.parse(row.coverage),
    observed_at: row.observedAt,
    source: json(row.source),
    window: row.window,
  };
}

function toUsageRecord(row: typeof usageRecord.$inferSelect): UsageRecord {
  return {
    id: row.id,
    runtime: row.runtime,
    session_id: row.sessionId,
    model: row.model,
    input: row.input,
    cached_input: row.cachedInput,
    cache_write: row.cacheWrite,
    output: row.output,
    reasoning: row.reasoning,
    calls: row.calls,
    first_at: row.firstAt,
    through: row.through,
    dispatch_id: row.dispatchId,
    run_id: row.runId,
    attribution: Attribution.parse(row.attribution),
    coverage: RecordCoverage.parse(row.coverage),
    op_key: row.opKey,
    created_at: row.createdAt,
  };
}

function substring(value: string): string {
  return `%${value
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_")}%`;
}

function toOperation(row: typeof operation.$inferSelect): Operation {
  return {
    op_key: row.opKey,
    intent: Intent.parse(row.intent),
    status: OperationStatus.parse(row.status),
    owner_generation: row.ownerGeneration,
    result_ref: jsonOrNull(row.resultRef),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function activationWhere(key: ActivationKey) {
  return and(
    eq(activation.scope, key.scope),
    eq(activation.scopeRef, key.scope_ref),
    eq(activation.kind, key.kind),
    eq(activation.name, key.name),
  );
}

function makeRepo(x: Executor): Repo {
  const repo: Repo = {
    ...makeDigestRepo(x),
    async insertRevision(row: NewRevision) {
      await x.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`${row.kind}.${row.name}`}))`,
      );
      const existing = await repo.getRevision(row.id);
      if (existing !== null) return { revision: existing, created: false };
      const [top] = await x
        .select({ rev: max(revision.rev) })
        .from(revision)
        .where(and(eq(revision.kind, row.kind), eq(revision.name, row.name)));
      const [inserted] = await x
        .insert(revision)
        .values({
          id: row.id,
          parent: row.parent,
          kind: row.kind,
          name: row.name,
          schemaVersion: row.schema_version,
          rev: (top?.rev ?? 0) + 1,
          scope: row.scope,
          scopeRef: row.scope_ref,
          value: row.value,
          actor: row.actor,
          reason: row.reason,
          ticket: row.ticket ?? null,
        })
        .returning();
      if (inserted === undefined)
        throw new Error("revision insert returned no row");
      return { revision: toRevision(inserted), created: true };
    },

    async getRevision(id) {
      const [row] = await x.select().from(revision).where(eq(revision.id, id));
      return row === undefined ? null : toRevision(row);
    },

    async getRevisionByRef(kind, name, rev) {
      const [row] = await x
        .select()
        .from(revision)
        .where(
          and(
            eq(revision.kind, kind),
            eq(revision.name, name),
            eq(revision.rev, rev),
          ),
        );
      return row === undefined ? null : toRevision(row);
    },

    async getActivation(key) {
      const [row] = await x
        .select()
        .from(activation)
        .where(activationWhere(key));
      return row === undefined ? null : toActivation(row);
    },

    async activeScopeRefs(kind, scope) {
      const rows = await x
        .select({ scopeRef: activation.scopeRef })
        .from(activation)
        .where(and(eq(activation.kind, kind), eq(activation.scope, scope)))
        .groupBy(activation.scopeRef)
        .orderBy(asc(activation.scopeRef));
      return rows.map((row) => row.scopeRef);
    },

    async listActivations(kind, scope, scopeRef) {
      const rows = await x
        .select()
        .from(activation)
        .where(
          and(
            eq(activation.kind, kind),
            eq(activation.scope, scope),
            eq(activation.scopeRef, scopeRef),
          ),
        )
        .orderBy(asc(activation.name));
      return rows.map(toActivation);
    },

    async activate(input: ActivateInput): Promise<ActivateResult> {
      if (input.expected === null) {
        const inserted = await x
          .insert(activation)
          .values({
            scope: input.scope,
            scopeRef: input.scope_ref,
            kind: input.kind,
            name: input.name,
            revisionId: input.revision_id,
            bundleId: input.bundle_id,
            activatedBy: input.activated_by,
            activatedAt: input.activated_at,
            previousRevisionId: null,
          })
          .onConflictDoNothing()
          .returning({ scope: activation.scope });
        if (inserted.length === 1) return { ok: true, previous: null };
      } else {
        const updated = await x
          .update(activation)
          .set({
            revisionId: input.revision_id,
            previousRevisionId: sql`${activation.revisionId}`,
            bundleId: input.bundle_id,
            activatedBy: input.activated_by,
            activatedAt: input.activated_at,
          })
          .where(
            and(
              activationWhere(input),
              eq(activation.revisionId, input.expected),
            ),
          )
          .returning({ previous: activation.previousRevisionId });
        const [row] = updated;
        if (row !== undefined) return { ok: true, previous: row.previous };
      }
      const current = await repo.getActivation(input);
      return { ok: false, active: current?.revision_id ?? null };
    },

    async insertSnapshot(row: Snapshot) {
      await x.insert(snapshot).values({
        runId: row.run_id,
        crewRevisionId: row.crew_revision_id,
        processRevisionId: row.process_revision_id,
        policyRevisionId: row.policy_revision_id,
        rateRevisionId: row.rate_revision_id,
        effectiveGateMap: row.effective_gate_map,
        hash: row.hash,
        pinnedAt: row.pinned_at,
        project: row.project,
        profile: row.profile,
      });
    },

    async getSnapshot(runId) {
      const [row] = await x
        .select()
        .from(snapshot)
        .where(eq(snapshot.runId, runId));
      if (row === undefined) return null;
      return {
        run_id: row.runId,
        crew_revision_id: row.crewRevisionId,
        process_revision_id: row.processRevisionId,
        policy_revision_id: row.policyRevisionId,
        rate_revision_id: row.rateRevisionId,
        effective_gate_map: json(row.effectiveGateMap),
        hash: row.hash,
        pinned_at: row.pinnedAt,
        project: row.project,
        profile: row.profile,
      };
    },

    async upsertStory(row: Story) {
      const values = {
        provider: row.provider,
        externalId: row.external_id,
        size: row.size,
        stage: row.stage,
        runId: row.run_id,
        dependencies: row.dependencies,
        syncedAt: row.synced_at,
        status: row.status,
        title: row.title,
        kickoffLine: row.kickoff_line,
      };
      await x
        .insert(story)
        .values(values)
        .onConflictDoUpdate({
          target: [story.provider, story.externalId],
          set: {
            size: values.size,
            stage: values.stage,
            runId: values.runId,
            dependencies: values.dependencies,
            syncedAt: values.syncedAt,
            status: values.status,
            title: values.title,
            kickoffLine: values.kickoffLine,
          },
        });
    },

    async syncStory(provider, externalId, change: StorySync) {
      await x
        .update(story)
        .set({
          status: change.status,
          title: change.title,
          kickoffLine: change.kickoff_line,
          syncedAt: change.synced_at,
        })
        .where(
          and(eq(story.provider, provider), eq(story.externalId, externalId)),
        );
    },

    async enqueueOutbox(row: NewOutboxRow) {
      const [inserted] = await x
        .insert(outbox)
        .values({ opKey: row.op_key, target: row.target, payload: row.payload })
        .returning();
      if (inserted === undefined)
        throw new Error("outbox insert returned no row");
      return toOutbox(inserted);
    },

    async listOutboxPending() {
      const rows = await x
        .select()
        .from(outbox)
        .where(and(isNull(outbox.ackedAt), lt(outbox.tries, OUTBOX_MAX_TRIES)))
        .orderBy(asc(outbox.id));
      return rows.map(toOutbox);
    },

    async listOutboxParked() {
      const rows = await x
        .select()
        .from(outbox)
        .where(and(isNull(outbox.ackedAt), gte(outbox.tries, OUTBOX_MAX_TRIES)))
        .orderBy(asc(outbox.id));
      return rows.map(toOutbox);
    },

    async ackOutbox(id, readback) {
      await x
        .update(outbox)
        .set({ ackedAt: sql`now()`, readback, lastError: null })
        .where(and(eq(outbox.id, id), isNull(outbox.ackedAt)));
    },

    async failOutbox(id, error, opts) {
      await x
        .update(outbox)
        .set({
          lastError: error,
          tries:
            opts?.park === true ? OUTBOX_MAX_TRIES : sql`${outbox.tries} + 1`,
        })
        .where(and(eq(outbox.id, id), isNull(outbox.ackedAt)));
    },

    async outboxByOpKey(opKey) {
      const [row] = await x
        .select()
        .from(outbox)
        .where(eq(outbox.opKey, opKey))
        .orderBy(asc(outbox.id))
        .limit(1);
      return row === undefined ? null : toOutbox(row);
    },

    async lockOutbox(id) {
      const [row] = await x
        .select()
        .from(outbox)
        .where(eq(outbox.id, id))
        .for("update");
      return row === undefined ? null : toOutbox(row);
    },

    async resetOutboxTries(id) {
      await x
        .update(outbox)
        .set({ tries: 0 })
        .where(and(eq(outbox.id, id), isNull(outbox.ackedAt)));
    },

    async insertGateReceipt(row: NewGateReceipt) {
      const [inserted] = await x
        .insert(gateReceipt)
        .values({
          gateId: row.gate_id,
          runId: row.run_id,
          taskId: row.task_id,
          scope: row.scope,
          specRevisionId: row.spec_revision_id,
          candidateSha: row.candidate_sha,
          deployedRevision: row.deployed_revision,
          keeper: row.keeper,
          outcome: row.outcome,
          source: row.source,
          syncState: row.sync_state,
          createdAt: row.created_at,
        })
        .returning();
      if (inserted === undefined)
        throw new Error("gate receipt insert returned no row");
      return toGateReceipt(inserted);
    },

    async listGateReceipts(runId) {
      const rows = await x
        .select()
        .from(gateReceipt)
        .where(eq(gateReceipt.runId, runId))
        .orderBy(asc(gateReceipt.id));
      return rows.map(toGateReceipt);
    },

    async failReceiptsSince(since, project) {
      const rows = await x
        .select({ receipt: gateReceipt })
        .from(gateReceipt)
        .leftJoin(snapshot, eq(snapshot.runId, gateReceipt.runId))
        .where(
          and(
            eq(gateReceipt.outcome, "FAIL"),
            gte(gateReceipt.createdAt, since),
            project === null ? undefined : eq(snapshot.project, project),
          ),
        )
        .orderBy(asc(gateReceipt.id));
      return rows.map((row) => toGateReceipt(row.receipt));
    },

    async setGateReceiptSync(id, state) {
      await x
        .update(gateReceipt)
        .set({ syncState: state })
        .where(eq(gateReceipt.id, id));
    },

    async getStory(provider, externalId) {
      const [row] = await x
        .select()
        .from(story)
        .where(
          and(eq(story.provider, provider), eq(story.externalId, externalId)),
        );
      return row === undefined ? null : toStory(row);
    },

    async insertRun(row: Run) {
      await x.insert(run).values({
        runId: row.run_id,
        storyProvider: row.story_provider,
        storyExternalId: row.story_external_id,
        host: row.host,
        coordinator: row.coordinator,
        ownerGeneration: row.owner_generation,
        snapshotHash: row.snapshot_hash,
        state: row.state,
        createdAt: row.created_at,
        coordinatorDispatchId: row.coordinator_dispatch_id,
      });
    },

    async getRun(runId) {
      const [row] = await x.select().from(run).where(eq(run.runId, runId));
      return row === undefined ? null : toRun(row);
    },

    async listHostRuns(host, states) {
      const rows = await x
        .select()
        .from(run)
        .where(and(eq(run.host, host), inArray(run.state, [...states])))
        .orderBy(asc(run.createdAt), asc(run.runId));
      return rows.map(toRun);
    },

    async listOpenRuns() {
      const rows = await x
        .select()
        .from(run)
        .where(inArray(run.state, ["active", "hold"]))
        .orderBy(asc(run.createdAt), asc(run.runId));
      return rows.map(toRun);
    },

    async newestRunEventId(runId) {
      const [row] = await x
        .select({ id: event.id })
        .from(event)
        .where(and(eq(event.runId, runId), ne(event.type, "receipt")))
        .orderBy(desc(event.id))
        .limit(1);
      return row?.id ?? null;
    },

    async lockRun(runId) {
      const [row] = await x
        .select()
        .from(run)
        .where(eq(run.runId, runId))
        .for("update");
      return row === undefined ? null : toRun(row);
    },

    async setRunState(runId, state) {
      await x.update(run).set({ state }).where(eq(run.runId, runId));
    },

    async advanceOwner(runId, change) {
      const rows = await x
        .update(run)
        .set({ ownerGeneration: change.to, coordinator: change.coordinator })
        .where(and(eq(run.runId, runId), eq(run.ownerGeneration, change.from)))
        .returning({ id: run.runId });
      return rows.length > 0;
    },

    async setRunCoordinator(runId, change) {
      const rows = await x
        .update(run)
        .set({
          coordinatorDispatchId: change.dispatch_id,
          coordinator: change.coordinator,
        })
        .where(
          and(eq(run.runId, runId), eq(run.ownerGeneration, change.generation)),
        )
        .returning({ id: run.runId });
      return rows.length > 0;
    },

    async insertTask(row: Task) {
      await x.insert(task).values({
        taskId: row.task_id,
        runId: row.run_id,
        stepId: row.step_id,
        lineageId: row.lineage_id,
        role: row.role,
        deps: row.deps,
        specRevisionId: row.spec_revision_id,
        state: row.state,
        reworkOf: row.rework_of,
        createdAt: row.created_at,
      });
    },

    async getTask(taskId) {
      const [row] = await x.select().from(task).where(eq(task.taskId, taskId));
      return row === undefined ? null : toTask(row);
    },

    async listTasks(runId) {
      const rows = await x
        .select()
        .from(task)
        .where(eq(task.runId, runId))
        .orderBy(asc(task.createdAt), asc(task.taskId));
      return rows.map(toTask);
    },

    async setTaskState(taskId, state) {
      await x.update(task).set({ state }).where(eq(task.taskId, taskId));
    },

    async setTaskDeps(taskId, deps) {
      await x.update(task).set({ deps }).where(eq(task.taskId, taskId));
    },

    async insertDispatch(row: Dispatch) {
      await x.insert(dispatch).values({
        dispatchId: row.dispatch_id,
        taskId: row.task_id,
        decisionId: row.decision_id,
        runId: row.run_id,
        ownerHost: row.owner_host,
        seat: row.seat,
        role: row.role,
        requestedLaunch: row.requested_launch,
        effectiveLaunch: row.effective_launch,
        modelAttribution: row.model_attribution,
        retryOf: row.retry_of,
        opKey: row.op_key,
        settlement: row.settlement,
        terminalHandle: row.terminal_handle,
        createdAt: row.created_at,
        settledAt: row.settled_at,
        activity: row.activity,
        manifestId: row.manifest_id,
        promptBytes: row.prompt_bytes,
      });
      await x.insert(dispatchActivity).values({
        dispatchId: row.dispatch_id,
        activity: row.activity,
        at: row.created_at,
      });
    },

    async getDispatch(dispatchId) {
      const [row] = await x
        .select()
        .from(dispatch)
        .where(eq(dispatch.dispatchId, dispatchId));
      return row === undefined ? null : toDispatch(row);
    },

    async openRunlessDispatches(host) {
      const rows = await x
        .select()
        .from(dispatch)
        .where(
          and(
            isNull(dispatch.runId),
            eq(dispatch.ownerHost, host),
            eq(dispatch.settlement, "open"),
          ),
        )
        .orderBy(asc(dispatch.dispatchId));
      return rows.map(toDispatch);
    },

    async listDispatches(runId) {
      const rows = await x
        .select()
        .from(dispatch)
        .where(eq(dispatch.runId, runId))
        .orderBy(asc(dispatch.dispatchId));
      return rows.map(toDispatch);
    },

    async settleDispatch(dispatchId, change) {
      const rows = await x.execute<{ id: string }>(sql`
        with moved as (
          update ledger.dispatch
          set activity = ${change.activity}, settlement = ${change.settlement},
            settled_at = ${change.settled_at?.toISOString() ?? null}::timestamptz
          where dispatch_id = ${dispatchId} and settlement = 'open'
          returning dispatch_id
        )
        insert into ledger.dispatch_activity (dispatch_id, activity, at)
        select dispatch_id, ${change.activity}, ${change.at.toISOString()}::timestamptz
        from moved
        returning dispatch_id as id`);
      return rows.length > 0;
    },

    async listDispatchActivity(dispatchId) {
      const rows = await x
        .select({
          activity: dispatchActivity.activity,
          at: dispatchActivity.at,
        })
        .from(dispatchActivity)
        .where(eq(dispatchActivity.dispatchId, dispatchId))
        .orderBy(asc(dispatchActivity.at), asc(dispatchActivity.id));
      return rows.map((row) => ({
        activity: Activity.parse(row.activity),
        at: row.at,
      }));
    },

    async hostRunningByProject(host) {
      const rows = await x
        .select({
          project: snapshot.project,
          count: sql<number>`count(*)::int`,
        })
        .from(dispatch)
        .innerJoin(run, eq(run.runId, dispatch.runId))
        .innerJoin(snapshot, eq(snapshot.runId, dispatch.runId))
        .where(and(eq(run.host, host), eq(dispatch.activity, "running")))
        .groupBy(snapshot.project);
      return Object.fromEntries(
        rows.flatMap((row) =>
          row.project === null ? [] : [[row.project, row.count]],
        ),
      );
    },

    async hostActivities(host) {
      const rows = await x
        .select({ activity: dispatch.activity })
        .from(dispatch)
        .where(eq(dispatch.ownerHost, host));
      return rows.map((row) => Activity.parse(row.activity));
    },

    async terminalSeat(host, handle) {
      const [worker] = await x
        .select({ seat: dispatch.seat })
        .from(dispatch)
        .where(
          and(
            eq(dispatch.ownerHost, host),
            eq(dispatch.terminalHandle, handle),
          ),
        )
        .limit(1);
      if (worker !== undefined) return worker.seat;
      const [coordinated] = await x
        .select({ runId: run.runId })
        .from(run)
        .where(and(eq(run.host, host), eq(run.coordinator, handle)))
        .limit(1);
      return coordinated === undefined ? null : "coordinator";
    },

    async unresolvedWorkers(host) {
      const terminalless = await x
        .select({ id: dispatch.dispatchId })
        .from(dispatch)
        .where(
          and(
            eq(dispatch.ownerHost, host),
            ne(dispatch.activity, "settled"),
            isNull(dispatch.terminalHandle),
          ),
        )
        .orderBy(asc(dispatch.dispatchId));
      const launching = await x
        .select({ id: operation.opKey })
        .from(operation)
        .where(
          and(
            inArray(operation.intent, ["dispatch", "retry", "decide_seat"]),
            inArray(operation.status, ["pending", "unknown"]),
          ),
        )
        .orderBy(asc(operation.opKey));
      const held = await x
        .select({ id: event.dispatchId })
        .from(event)
        .innerJoin(run, eq(run.runId, event.runId))
        .where(
          and(
            eq(run.host, host),
            eq(run.state, "hold"),
            eq(event.type, "unknown_launch"),
            sql`${event.payload}->>'follow_up_of' is null`,
            sql`not exists (select 1 from ledger.event resumed where resumed.run_id = ${event.runId} and resumed.type = 'resume' and resumed.task_id is null and resumed.id > ${event.id})`,
          ),
        )
        .orderBy(asc(event.dispatchId));
      return [...terminalless, ...launching, ...held].flatMap((row) =>
        row.id === null ? [] : [row.id],
      );
    },

    async tryLockTick(host, agenda) {
      const key =
        agenda === undefined ? `tick:${host}` : `tick:${host}:${agenda}`;
      const [row] = await x.execute<{ locked: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtext(${key})) as locked`,
      );
      return row?.locked === true;
    },

    async lockQuota(host) {
      await x.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`quota:${host}`}))`,
      );
    },

    async lockClaim(story) {
      await x.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`claim:${story}`}))`,
      );
    },

    async lockGroom(story) {
      await x.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`groom:${story}`}))`,
      );
    },

    async insertLearning(row: NewLearning) {
      const [inserted] = await x
        .insert(learning)
        .values({
          sourceStory: row.source_story,
          evidenceRefs: row.evidence_refs,
          text: row.text,
          adoption: row.adoption,
          area: row.area,
          projectId: row.project_id,
          kind: row.kind,
          expected: row.expected,
          theme: row.theme,
          actionStory: row.action_story,
          createdAt: row.created_at,
          adoptionAt: row.adoption_at,
        })
        .returning();
      if (inserted === undefined)
        throw new Error("learning insert returned no row");
      return toLearning(inserted, 0);
    },

    async getLearning(id: number) {
      const [row] = await x
        .select({ row: learning, occurrences: occurrenceCount })
        .from(learning)
        .where(eq(learning.id, id));
      return row === undefined ? null : toLearning(row.row, row.occurrences);
    },

    async listLearningsOfKind(kind: string) {
      const rows = await x
        .select({ row: learning, occurrences: occurrenceCount })
        .from(learning)
        .where(eq(learning.kind, kind))
        .orderBy(asc(learning.id));
      return rows.map((row) => toLearning(row.row, row.occurrences));
    },

    async insertOccurrence(row: NewOccurrence) {
      const [inserted] = await x
        .insert(learningOccurrence)
        .values({
          learningId: row.learning_id,
          story: row.story,
          occurredOn: row.occurred_on,
          reporter: row.reporter,
          wording: row.wording,
          evidenceId: row.evidence_id,
          createdAt: row.created_at,
        })
        .onConflictDoNothing({
          target: [
            learningOccurrence.learningId,
            learningOccurrence.evidenceId,
          ],
        })
        .returning({ id: learningOccurrence.id });
      if (inserted !== undefined) return { id: inserted.id, created: true };
      const [existing] = await x
        .select({ id: learningOccurrence.id })
        .from(learningOccurrence)
        .where(
          and(
            eq(learningOccurrence.learningId, row.learning_id),
            eq(learningOccurrence.evidenceId, row.evidence_id),
          ),
        );
      if (existing === undefined)
        throw new Error("learning occurrence conflict returned no row");
      return { id: existing.id, created: false };
    },

    async countOccurrencesSince(learningId: number, since: Date) {
      const [row] = await x
        .select({ n: sql<number>`count(*)::int` })
        .from(learningOccurrence)
        .where(
          and(
            eq(learningOccurrence.learningId, learningId),
            gt(learningOccurrence.createdAt, since),
          ),
        );
      return row?.n ?? 0;
    },

    async setLearningAdoption(id: number, adoption: Adoption, at: Date) {
      await x
        .update(learning)
        .set({ adoption, adoptionAt: at })
        .where(eq(learning.id, id));
    },

    async setLearningTheme(id: number, theme: string) {
      await x.update(learning).set({ theme }).where(eq(learning.id, id));
    },

    async setLearningActionStory(id: number, story: string) {
      await x
        .update(learning)
        .set({ actionStory: story })
        .where(eq(learning.id, id));
    },

    async listLearnings(filter: LearningFilter) {
      const rows = await x
        .select({ row: learning, occurrences: occurrenceCount })
        .from(learning)
        .where(
          and(
            filter.story === undefined
              ? undefined
              : eq(learning.sourceStory, filter.story),
            filter.adoption === undefined
              ? undefined
              : eq(learning.adoption, filter.adoption),
            filter.area === undefined
              ? undefined
              : eq(learning.area, filter.area),
            filter.project === undefined
              ? undefined
              : filter.project === null
                ? isNull(learning.projectId)
                : eq(learning.projectId, filter.project),
            filter.text === undefined
              ? undefined
              : ilike(learning.text, substring(filter.text)),
          ),
        )
        .orderBy(desc(learning.createdAt), desc(learning.id));
      return rows.map((row) => toLearning(row.row, row.occurrences));
    },

    async insertUsageObservation(row: NewUsageObservation) {
      const [inserted] = await x
        .insert(usageObservation)
        .values({
          provider: row.provider,
          seat: row.seat,
          windowStart: row.window_start,
          windowEnd: row.window_end,
          value: row.value,
          coverage: row.coverage,
          observedAt: row.observed_at,
          source: row.source,
        })
        .returning();
      if (inserted === undefined)
        throw new Error("usage observation insert returned no row");
      return toUsageObservation(inserted);
    },

    async latestUsageObservations(providers: readonly string[]) {
      if (providers.length === 0) return [];
      const rows = await x
        .selectDistinctOn([usageObservation.provider])
        .from(usageObservation)
        .where(inArray(usageObservation.provider, [...providers]))
        .orderBy(
          asc(usageObservation.provider),
          desc(usageObservation.observedAt),
          desc(usageObservation.id),
        );
      return rows.map(toUsageObservation);
    },

    async latestUsageWindows(providers: readonly string[]) {
      if (providers.length === 0) return [];
      const rows = await x
        .selectDistinctOn([usageObservation.provider, usageObservation.window])
        .from(usageObservation)
        .where(inArray(usageObservation.provider, [...providers]))
        .orderBy(
          asc(usageObservation.provider),
          asc(usageObservation.window),
          desc(usageObservation.observedAt),
          desc(usageObservation.id),
        );
      return rows.map(toUsageObservation);
    },

    async insertUsageRecord(row: NewUsageRecord) {
      const [inserted] = await x
        .insert(usageRecord)
        .values({
          runtime: row.runtime,
          sessionId: row.session_id,
          model: row.model,
          input: row.input,
          cachedInput: row.cached_input,
          cacheWrite: row.cache_write,
          output: row.output,
          reasoning: row.reasoning,
          calls: row.calls,
          firstAt: row.first_at,
          through: row.through,
          dispatchId: row.dispatch_id,
          runId: row.run_id,
          attribution: row.attribution,
          coverage: row.coverage,
          opKey: row.op_key,
          createdAt: row.created_at,
        })
        .returning();
      if (inserted === undefined)
        throw new Error("usage record insert returned no row");
      return toUsageRecord(inserted);
    },

    async usageWatermark(runtime: string, sessionId: string) {
      const [row] = await x
        .select({ through: sql<Date | null>`max(${usageRecord.through})` })
        .from(usageRecord)
        .where(
          and(
            eq(usageRecord.runtime, runtime),
            eq(usageRecord.sessionId, sessionId),
          ),
        );
      const through = row?.through ?? null;
      return through === null ? null : new Date(through);
    },

    async listUsageRecords(window) {
      const rows = await x
        .select()
        .from(usageRecord)
        .where(
          and(
            ne(usageRecord.attribution, "locator"),
            gte(usageRecord.through, window.from),
            lt(usageRecord.through, window.to),
          ),
        )
        .orderBy(asc(usageRecord.id));
      return rows.map(toUsageRecord);
    },

    async listDispatchUsageRecords(dispatchIds) {
      if (dispatchIds.length === 0) return [];
      const rows = await x
        .select()
        .from(usageRecord)
        .where(inArray(usageRecord.dispatchId, [...dispatchIds]))
        .orderBy(asc(usageRecord.id));
      return rows.map(toUsageRecord);
    },

    async listRunUsageRecords(runId) {
      const rows = await x
        .select()
        .from(usageRecord)
        .where(
          or(
            eq(usageRecord.runId, runId),
            inArray(
              usageRecord.dispatchId,
              x
                .select({ id: dispatch.dispatchId })
                .from(dispatch)
                .where(eq(dispatch.runId, runId)),
            ),
          ),
        )
        .orderBy(asc(usageRecord.id));
      return rows.map(toUsageRecord);
    },

    async listSettledDispatches(window) {
      const rows = await x
        .select()
        .from(dispatch)
        .where(
          and(
            gte(dispatch.settledAt, window.from),
            lt(dispatch.settledAt, window.to),
          ),
        )
        .orderBy(asc(dispatch.dispatchId));
      return rows.map(toDispatch);
    },

    async listRunsDone(window) {
      const rows = await x
        .select({
          runId: sql<string>`${operation.resultRef}->'request'->>'run_id'`,
          doneAt: operation.updatedAt,
        })
        .from(operation)
        .where(
          and(
            eq(operation.intent, "close"),
            eq(operation.status, "done"),
            sql`${operation.resultRef}->'request'->>'step' = 'done'`,
            gte(operation.updatedAt, window.from),
            lt(operation.updatedAt, window.to),
          ),
        )
        .orderBy(asc(operation.updatedAt), asc(operation.opKey));
      return rows.map((row) => ({ run_id: row.runId, done_at: row.doneAt }));
    },

    async dispatchByLocator(harness: string, sessionId: string) {
      const [row] = await x
        .select()
        .from(dispatch)
        .where(
          sql`${dispatch.effectiveLaunch}->'transcript' = ${JSON.stringify({ harness, session_id: sessionId })}::jsonb`,
        )
        .orderBy(desc(dispatch.createdAt), desc(dispatch.dispatchId))
        .limit(1);
      return row === undefined ? null : toDispatch(row);
    },

    async hostStartedDispatches(host: string) {
      const rows = await x
        .select()
        .from(dispatch)
        .where(
          sql`exists (select 1 from ${event} where ${event.dispatchId} = ${dispatch.dispatchId} and ${event.type} = 'start' and ${event.host} = ${host})`,
        )
        .orderBy(desc(dispatch.createdAt), desc(dispatch.dispatchId));
      return rows.map(toDispatch);
    },

    async listDecisions(scope) {
      if (scope.story === null) return [];
      const rows = await x
        .select({ decision, externalId: run.storyExternalId })
        .from(decision)
        .innerJoin(run, eq(run.runId, decision.runId))
        .where(
          and(
            eq(run.storyExternalId, scope.story),
            isNotNull(decision.closedAt),
          ),
        )
        .orderBy(asc(decision.closedAt), asc(decision.id));
      return rows.map(({ decision: row, externalId }): Decision => ({
        id: row.id,
        scope: { kind: "story", ref: externalId },
        question: row.question,
        outcome: OutcomeText.safeParse(row.outcome).data?.text ?? row.state,
        decided_at: row.closedAt ?? row.createdAt,
        in_force_until: null,
        standing: false,
      }));
    },

    async insertDecision(row: DecisionRow) {
      await x.insert(decision).values({
        id: row.id,
        runId: row.run_id,
        taskId: row.task_id,
        category: row.category,
        effect: row.effect,
        question: row.question,
        options: row.options,
        manifestId: row.manifest_id,
        state: row.state,
        outcome: row.outcome,
        reason: row.reason,
        binding: row.binding,
        budget: row.budget,
        spent: row.spent,
        supersedesDecisionId: row.supersedes_decision_id,
        adoption: row.adoption,
        adoptionEvidence: row.adoption_evidence,
        createdAt: row.created_at,
        closedAt: row.closed_at,
      });
    },

    async getDecision(id) {
      const [row] = await x.select().from(decision).where(eq(decision.id, id));
      return row === undefined ? null : toDecision(row);
    },

    async updateDecisionState(id, change) {
      const reopened = openStates.includes(stateText(change.to));
      const rows = await x
        .update(decision)
        .set({
          state: stateText(change.to),
          reason: reasonOf(change.to),
          ...(reopened
            ? { outcome: change.outcome, closedAt: null }
            : {
                ...(change.outcome === null ? {} : { outcome: change.outcome }),
                ...(change.closed_at === null
                  ? {}
                  : { closedAt: change.closed_at }),
              }),
        })
        .where(and(eq(decision.id, id), eq(decision.state, change.from)))
        .returning({ id: decision.id });
      return rows.length > 0;
    },

    async setDecisionSpent(id, spent) {
      await x.update(decision).set({ spent }).where(eq(decision.id, id));
    },

    async setDecisionManifest(id, from, to) {
      const rows = await x
        .update(decision)
        .set({ manifestId: to })
        .where(and(eq(decision.id, id), eq(decision.manifestId, from)))
        .returning({ id: decision.id });
      return rows.length > 0;
    },

    async liveRunsPinningPolicyScope(scope, scopeRef) {
      const rows = await x
        .select({ runId: snapshot.runId })
        .from(snapshot)
        .innerJoin(revision, eq(revision.id, snapshot.policyRevisionId))
        .where(
          and(
            or(
              and(eq(revision.scope, scope), eq(revision.scopeRef, scopeRef)),
              scope === "project" ? eq(snapshot.project, scopeRef) : undefined,
            ),
            sql`(exists (select 1 from ${decision} where ${decision.runId} = ${snapshot.runId} and ${inArray(decision.state, openStates)})
              or exists (select 1 from ${task} where ${task.runId} = ${snapshot.runId} and ${task.state} not in ('done', 'superseded', 'failed')))`,
          ),
        )
        .orderBy(asc(snapshot.runId));
      return rows.map((row) => row.runId);
    },

    async insertDecisionRound(row: DecisionRound) {
      await x.insert(decisionRound).values({
        decisionId: row.decision_id,
        round: row.round,
        deciderDispatchId: row.decider_dispatch_id,
        auditorDispatchId: row.auditor_dispatch_id,
        proposal: row.proposal,
        audit: row.audit,
        stance: row.stance,
        manifestId: row.manifest_id,
        ts: row.ts,
      });
    },

    async listDecisionRounds(decisionId) {
      const rows = await x
        .select()
        .from(decisionRound)
        .where(eq(decisionRound.decisionId, decisionId))
        .orderBy(asc(decisionRound.round));
      return rows.map(toDecisionRound);
    },

    async openDecisionsForRun(runId) {
      const rows = await x
        .select()
        .from(decision)
        .where(
          and(eq(decision.runId, runId), inArray(decision.state, openStates)),
        )
        .orderBy(asc(decision.createdAt), asc(decision.id));
      return rows.map(toDecision);
    },

    async listRunDecisions(runId) {
      const rows = await x
        .select()
        .from(decision)
        .where(eq(decision.runId, runId))
        .orderBy(asc(decision.createdAt), asc(decision.id));
      return rows.map(toDecision);
    },

    async setDispatchActivity(dispatchId, activity, at) {
      const rows = await x.execute<{ id: string }>(sql`
        with moved as (
          update ledger.dispatch set activity = ${activity}
          where dispatch_id = ${dispatchId} and settlement = 'open'
          returning dispatch_id
        )
        insert into ledger.dispatch_activity (dispatch_id, activity, at)
        select dispatch_id, ${activity}, ${at.toISOString()}::timestamptz from moved
        returning dispatch_id as id`);
      return rows.length > 0;
    },

    async insertManifest(row: EvidenceManifest) {
      const existing = await repo.getManifest(row.id);
      if (existing !== null) return { manifest: existing, created: false };
      const inserted = await x
        .insert(evidenceManifest)
        .values({
          id: row.id,
          runId: row.run_id,
          taskId: row.task_id,
          decisionId: row.decision_id,
          parentId: row.parent_id,
          references: row.references,
          tests: row.tests,
          createdAt: row.created_at,
        })
        .onConflictDoNothing({ target: evidenceManifest.id })
        .returning();
      const [stored] = inserted;
      if (stored !== undefined)
        return { manifest: toManifest(stored), created: true };
      const raced = await repo.getManifest(row.id);
      if (raced === null) throw new Error("manifest insert returned no row");
      return { manifest: raced, created: false };
    },

    async getManifest(id) {
      const [row] = await x
        .select()
        .from(evidenceManifest)
        .where(eq(evidenceManifest.id, id));
      return row === undefined ? null : toManifest(row);
    },

    async setManifestTests(id, tests) {
      const updated = await x
        .update(evidenceManifest)
        .set({ tests: [...tests] })
        .where(eq(evidenceManifest.id, id))
        .returning({ id: evidenceManifest.id });
      if (updated.length === 0) throw new Error(`manifest ${id} is missing`);
    },

    async readBrief(externalId) {
      const storyRows =
        externalId === null
          ? await x
              .select()
              .from(story)
              .orderBy(asc(story.provider), asc(story.externalId))
          : await x
              .select()
              .from(story)
              .where(eq(story.externalId, externalId))
              .orderBy(asc(story.provider), asc(story.externalId));
      const stories: BriefTree["stories"][number][] = [];
      for (const row of storyRows) {
        const storyRow = toStory(row);
        const runRows = await x
          .select()
          .from(run)
          .where(
            and(
              eq(run.storyProvider, row.provider),
              eq(run.storyExternalId, row.externalId),
            ),
          )
          .orderBy(asc(run.runId));
        const runs: BriefRun[] = [];
        for (const runRow of runRows) {
          const snap = await repo.getSnapshot(runRow.runId);
          const taskRows = await x
            .select()
            .from(task)
            .where(eq(task.runId, runRow.runId))
            .orderBy(asc(task.taskId));
          const dispatchRows = await x
            .select()
            .from(dispatch)
            .where(eq(dispatch.runId, runRow.runId))
            .orderBy(asc(dispatch.dispatchId));
          const eventRows = await x
            .select()
            .from(event)
            .where(eq(event.runId, runRow.runId))
            .orderBy(asc(event.id));
          const runTasks = taskRows.map(toTask);
          const runDispatches = dispatchRows.map(toDispatch);
          const runEvents = eventRows.map(toEvent);
          const keys = new Set<string>();
          for (const row of runEvents) {
            if (row.op_key !== null) keys.add(row.op_key);
          }
          for (const row of runDispatches) keys.add(row.op_key);
          const operationRows =
            keys.size === 0
              ? []
              : await x
                  .select()
                  .from(operation)
                  .where(inArray(operation.opKey, [...keys]));
          const runOperations = operationRows.map(toOperation);
          const dispatches: BriefDispatch[] = [];
          for (const row of runDispatches) {
            const manifest =
              row.manifest_id === null
                ? null
                : await repo.getManifest(row.manifest_id);
            const start = runEvents.find(
              (item) =>
                item.type === "start" && item.dispatch_id === row.dispatch_id,
            );
            dispatches.push({
              ...row,
              tests: manifest?.tests ?? [],
              fallback_of:
                start === undefined ? null : startFallbackOf(start.payload),
            });
          }
          const runRecord = toRun(runRow);
          runs.push({
            run: runRecord,
            snapshot:
              snap === null
                ? null
                : {
                    hash: snap.hash,
                    pinned_at: snap.pinned_at,
                    crew_revision_id: snap.crew_revision_id,
                    process_revision_id: snap.process_revision_id,
                    policy_revision_id: snap.policy_revision_id,
                    project: snap.project,
                    profile: snap.profile,
                    crew: await repo.getRevision(snap.crew_revision_id),
                    process: await repo.getRevision(snap.process_revision_id),
                    policy: await repo.getRevision(snap.policy_revision_id),
                  },
            tasks: runTasks,
            dispatches,
            decisions: await repo.openDecisionsForRun(runRow.runId),
            counters: countBriefRun(
              { run_id: runRow.runId },
              runTasks,
              runDispatches,
              runEvents,
              runOperations,
            ),
            measurement: measureBriefRun(
              runRecord,
              runTasks,
              runDispatches,
              runEvents,
              runOperations,
              await repo.listRunDecisions(runRow.runId),
            ),
            event_count: runEvents.length,
          });
        }
        stories.push({
          story: storyRow,
          runs,
          counters: sumBriefCounters(runs.map((row) => row.counters)),
        });
      }
      return { stories };
    },

    async readGates(externalId) {
      const storyRows = await x
        .select()
        .from(story)
        .where(eq(story.externalId, externalId))
        .orderBy(asc(story.provider), asc(story.externalId));
      if (storyRows.length === 0) return { stories: [] };
      const current = storyRows.flatMap((row) =>
        row.runId === null ? [] : [row.runId],
      );
      const runRows = await x
        .select()
        .from(run)
        .where(
          and(
            or(
              ...storyRows.map((row) =>
                and(
                  eq(run.storyProvider, row.provider),
                  eq(run.storyExternalId, row.externalId),
                ),
              ),
            ),
            or(
              inArray(run.state, ["active", "hold"]),
              inArray(run.runId, current),
            ),
          ),
        )
        .orderBy(asc(run.runId));
      const runIds = runRows.map((row) => row.runId);
      const snapRows =
        runIds.length === 0
          ? []
          : await x
              .select()
              .from(snapshot)
              .where(inArray(snapshot.runId, runIds));
      const revisionIds = [
        ...new Set(
          snapRows.flatMap((row) => [
            row.processRevisionId,
            row.policyRevisionId,
          ]),
        ),
      ];
      const revisionRows =
        revisionIds.length === 0
          ? []
          : await x
              .select()
              .from(revision)
              .where(inArray(revision.id, revisionIds));
      const taskRows =
        runIds.length === 0
          ? []
          : await x
              .select()
              .from(task)
              .where(inArray(task.runId, runIds))
              .orderBy(asc(task.taskId));
      const decisionRows =
        runIds.length === 0
          ? []
          : await x
              .select()
              .from(decision)
              .where(
                and(
                  inArray(decision.runId, runIds),
                  inArray(decision.state, openStates),
                ),
              )
              .orderBy(asc(decision.createdAt), asc(decision.id));
      const revisions = new Map(
        revisionRows.map((row) => [row.id, toRevision(row)]),
      );
      const snapshots = new Map(snapRows.map((row) => [row.runId, row]));
      const runs = runRows.map((row): GatesRun => {
        const snap = snapshots.get(row.runId);
        return {
          run: toRun(row),
          snapshot:
            snap === undefined
              ? null
              : {
                  process_revision_id: snap.processRevisionId,
                  process: revisions.get(snap.processRevisionId) ?? null,
                  policy: revisions.get(snap.policyRevisionId) ?? null,
                },
          tasks: taskRows
            .filter((item) => item.runId === row.runId)
            .map(toTask),
          decisions: decisionRows
            .filter((item) => item.runId === row.runId)
            .map(toDecision),
        };
      });
      return {
        stories: storyRows.map((row) => ({
          story: toStory(row),
          runs: runs.filter(
            (item) =>
              item.run.story_provider === row.provider &&
              item.run.story_external_id === row.externalId,
          ),
        })),
      };
    },

    async appendEvent(row: NewEvent) {
      const [inserted] = await x
        .insert(event)
        .values({
          type: row.type,
          ts: row.ts,
          host: row.host,
          runId: row.run_id,
          taskId: row.task_id,
          dispatchId: row.dispatch_id,
          opKey: row.op_key,
          payload: row.payload,
          source: row.source,
        })
        .returning();
      if (inserted === undefined)
        throw new Error("event insert returned no row");
      return toEvent(inserted);
    },

    async firstEvent(runId, types, options) {
      const [row] = await x
        .select()
        .from(event)
        .where(
          and(
            eq(event.runId, runId),
            inArray(event.type, [...types]),
            options?.runWide === true ? isNull(event.dispatchId) : undefined,
          ),
        )
        .orderBy(asc(event.ts), asc(event.id))
        .limit(1);
      return row === undefined ? null : toEvent(row);
    },

    async dispatchEvent(dispatchId, type) {
      const [row] = await x
        .select()
        .from(event)
        .where(and(eq(event.dispatchId, dispatchId), eq(event.type, type)))
        .orderBy(asc(event.ts), asc(event.id))
        .limit(1);
      return row === undefined ? null : toEvent(row);
    },

    async messageRecorded(runId, messageId) {
      const rows = await x
        .select({ id: event.id })
        .from(event)
        .where(
          and(
            eq(event.runId, runId),
            sql`${event.payload}->>'message_id' = ${messageId}`,
          ),
        )
        .limit(1);
      return rows.length > 0;
    },

    async commentSpent(commentId) {
      const source = JSON.stringify({
        kind: "tracker_comment",
        comment_id: commentId,
      });
      const refused = JSON.stringify({ comment_id: commentId });
      const done = JSON.stringify({ source: { comment_id: commentId } });
      const rows = await x.execute<{ spent: boolean }>(sql`
        select exists (
          select 1 from ledger.event
          where type = 'activation' and source @> ${source}::jsonb
        ) or exists (
          select 1 from ledger.operation
          where intent in ('config_apply', 'config_activate')
            and status in ('done', 'refused')
            and (result_ref @> ${refused}::jsonb or result_ref @> ${done}::jsonb)
        ) as spent`);
      return rows[0]?.spent === true;
    },

    async eventWith(type, payload) {
      const [row] = await x
        .select()
        .from(event)
        .where(
          and(
            eq(event.type, type),
            sql`${event.payload} @> ${JSON.stringify(payload)}::jsonb`,
          ),
        )
        .orderBy(asc(event.id))
        .limit(1);
      return row === undefined ? null : toEvent(row);
    },

    async eventsWith(type, payload) {
      const rows = await x
        .select()
        .from(event)
        .where(
          and(
            eq(event.type, type),
            sql`${event.payload} @> ${JSON.stringify(payload)}::jsonb`,
          ),
        )
        .orderBy(asc(event.id));
      return rows.map(toEvent);
    },

    async receiptEvent(opKey, verb) {
      const [row] = await x
        .select()
        .from(event)
        .where(
          and(
            eq(event.type, "receipt"),
            eq(event.opKey, opKey),
            sql`${event.source}->>'verb' = ${verb}`,
          ),
        )
        .orderBy(desc(event.id))
        .limit(1);
      return row === undefined ? null : toEvent(row);
    },

    async recordTrigger(row) {
      const [inserted] = await x
        .insert(event)
        .values({
          type: row.type,
          ts: row.ts,
          host: row.host,
          runId: row.run_id,
          taskId: row.task_id,
          dispatchId: row.dispatch_id,
          opKey: row.op_key,
          payload: row.payload,
          source: row.source,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted !== undefined)
        return { event: toEvent(inserted), created: true };
      const payload = row.payload as Record<string, Json>;
      const [stored] = await x
        .select()
        .from(event)
        .where(
          and(
            eq(event.type, "trigger"),
            sql`${event.payload}->>'source' = ${payload["source"]}`,
            sql`${event.payload}->>'trigger_id' = ${payload["trigger_id"]}`,
          ),
        );
      if (stored === undefined)
        throw new Error("trigger insert conflicted and no trigger is stored");
      return { event: toEvent(stored), created: false };
    },

    async claimStandupDay(row) {
      const [inserted] = await x
        .insert(event)
        .values({
          type: row.type,
          ts: row.ts,
          host: row.host,
          runId: row.run_id,
          taskId: row.task_id,
          dispatchId: row.dispatch_id,
          opKey: row.op_key,
          payload: row.payload,
          source: row.source,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted !== undefined)
        return { event: toEvent(inserted), created: true };
      const payload = row.payload as Record<string, Json>;
      const [stored] = await x
        .select()
        .from(event)
        .where(
          and(
            eq(event.type, "standup"),
            sql`${event.payload}->>'day' = ${payload["day"]}`,
          ),
        );
      if (stored === undefined)
        throw new Error("standup insert conflicted and no standup is stored");
      return { event: toEvent(stored), created: false };
    },

    async latestEventWith(type, payload) {
      const [row] = await x
        .select()
        .from(event)
        .where(
          and(
            eq(event.type, type),
            sql`${event.payload} @> ${JSON.stringify(payload)}::jsonb`,
          ),
        )
        .orderBy(desc(event.id))
        .limit(1);
      return row === undefined ? null : toEvent(row);
    },

    async latestEvent(runId, type, options) {
      const [row] = await x
        .select()
        .from(event)
        .where(
          and(
            eq(event.runId, runId),
            eq(event.type, type),
            options?.taskId === undefined
              ? undefined
              : eq(event.taskId, options.taskId),
            options?.dispatchId === undefined
              ? undefined
              : eq(event.dispatchId, options.dispatchId),
          ),
        )
        .orderBy(desc(event.id))
        .limit(1);
      return row === undefined ? null : toEvent(row);
    },

    async latestHostEvent(host, type, payload) {
      const [row] = await x
        .select()
        .from(event)
        .where(
          and(
            eq(event.host, host),
            eq(event.type, type),
            sql`${event.payload} @> ${JSON.stringify(payload)}::jsonb`,
          ),
        )
        .orderBy(desc(event.id))
        .limit(1);
      return row === undefined ? null : toEvent(row);
    },

    async newestPersonEvent(host) {
      const [row] = await x
        .select({ id: event.id, ts: event.ts })
        .from(event)
        .where(
          or(
            and(
              eq(event.host, host),
              or(
                sql`${event.payload}->>'actor' like 'person:%'`,
                sql`${event.source}->>'actor' like 'person:%'`,
              ),
            ),
            and(
              eq(event.type, "standup"),
              sql`${event.source}->>'actor' like 'person:%'`,
            ),
          ),
        )
        .orderBy(desc(event.id))
        .limit(1);
      return row ?? null;
    },

    async hostsWithHostDrain() {
      const rows = await x
        .selectDistinctOn([event.host], { host: event.host })
        .from(event)
        .where(
          and(
            eq(event.type, "drain"),
            sql`${event.payload} @> '{"scope":"host"}'::jsonb`,
          ),
        )
        .orderBy(asc(event.host));
      return rows.map((row) => row.host);
    },

    async listEvents(runId, type) {
      const rows = await x
        .select()
        .from(event)
        .where(and(eq(event.runId, runId), eq(event.type, type)))
        .orderBy(asc(event.id));
      return rows.map(toEvent);
    },

    async eventsBetween(since, until) {
      const rows = await x
        .select()
        .from(event)
        .where(and(gte(event.ts, since), lt(event.ts, until)))
        .orderBy(asc(event.ts), asc(event.id));
      return rows.map(toEvent);
    },

    async insertOperation(row: NewOperation) {
      const inserted = await x
        .insert(operation)
        .values({
          opKey: row.op_key,
          intent: row.intent,
          status: "pending",
          ownerGeneration: row.owner_generation,
          resultRef: row.result_ref ?? null,
          createdAt: row.at,
          updatedAt: row.at,
        })
        .onConflictDoNothing()
        .returning();
      const [created] = inserted;
      if (created !== undefined)
        return { operation: toOperation(created), created: true };
      const existing = await repo.getOperation(row.op_key);
      if (existing === null)
        throw new Error(`operation ${row.op_key} vanished`);
      return { operation: existing, created: false };
    },

    async getOperation(opKey) {
      const [row] = await x
        .select()
        .from(operation)
        .where(eq(operation.opKey, opKey));
      return row === undefined ? null : toOperation(row);
    },

    async launchReservations(intents) {
      return x
        .select({
          op_key: operation.opKey,
          intent: operation.intent,
          status: operation.status,
          result_ref: operation.resultRef,
        })
        .from(operation)
        .where(
          and(
            inArray(operation.intent, [...intents]),
            inArray(operation.status, ["pending", "unknown"]),
          ),
        )
        .then((rows) =>
          rows.map((row) => ({
            op_key: row.op_key,
            intent: Intent.parse(row.intent),
            status: OperationStatus.parse(row.status),
            result_ref: jsonOrNull(row.result_ref),
          })),
        );
    },

    async listOperations(intents, statuses) {
      const rows = await x
        .select()
        .from(operation)
        .where(
          and(
            inArray(operation.intent, [...intents]),
            inArray(operation.status, [...statuses]),
          ),
        )
        .orderBy(asc(operation.createdAt), asc(operation.opKey));
      return rows.map(toOperation);
    },

    async moveOperation(opKey, to, resultRef, at) {
      const [row] = await x
        .update(operation)
        .set({ status: to, resultRef, updatedAt: at })
        .where(
          and(
            eq(operation.opKey, opKey),
            inArray(operation.status, statusesMovingTo(to)),
          ),
        )
        .returning();
      if (row !== undefined) return toOperation(row);
      const current = await repo.getOperation(opKey);
      throw new Error(
        `operation ${opKey} cannot move from ${current?.status ?? "missing"} to ${to}`,
      );
    },
  };
  return repo;
}

class BundleRefused extends Error {
  constructor(
    readonly index: number,
    readonly active: string | null,
  ) {
    super("bundle refused");
  }
}

export function makeDb(database: Database): Db {
  const base = makeRepo(database);
  const transaction = <T>(work: (tx: Repo) => Promise<T>): Promise<T> =>
    database.transaction((tx) => work(makeRepo(tx)));
  return {
    ...base,
    transaction,
    insertRevision: (row) => transaction((tx) => tx.insertRevision(row)),
    async activateBundle(items, bundleId): Promise<BundleResult> {
      try {
        await transaction(async (tx) => {
          for (const [index, item] of items.entries()) {
            const result = await tx.activate({ ...item, bundle_id: bundleId });
            if (!result.ok) throw new BundleRefused(index, result.active);
          }
        });
        return { ok: true };
      } catch (error) {
        if (error instanceof BundleRefused)
          return { ok: false, index: error.index, active: error.active };
        throw error;
      }
    },
  };
}
