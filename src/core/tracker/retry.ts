import { Json } from "../domain/json.ts";
import { OUTBOX_MAX_TRIES, OutboxPayload } from "../domain/ledger.ts";
import { refuse, type Refused } from "../domain/outcome.ts";
import type { Db } from "../ports/db.ts";

export interface OutboxRetryResult {
  outbox_id: number;
  op_key: string;
  story: string | null;
  run_id: string | null;
  tries: number;
  last_error: string | null;
  event_id: number;
  nextSteps: string[];
}

export interface RetryInput {
  id: number;
  actor: string;
  host: string;
  now: Date;
}

/** Puts one parked tracker outbox row back in the drain by resetting its tries to 0. */
export function retryOutbox(
  db: Db,
  input: RetryInput,
): Promise<{ ok: true; result: OutboxRetryResult } | Refused> {
  const { id } = input;
  return db.transaction(async (tx) => {
    const row = await tx.lockOutbox(id);
    if (row === null)
      return refuse(
        "outbox_not_found",
        `tracker outbox row ${id} does not exist`,
        ["pod check names each parked row by id"],
      );
    if (row.acked_at !== null)
      return refuse(
        "outbox_not_parked",
        `tracker outbox row ${id} is acked at ${row.acked_at.toISOString()}; there is nothing to retry`,
        [],
      );
    if (row.tries < OUTBOX_MAX_TRIES)
      return refuse(
        "outbox_not_parked",
        `tracker outbox row ${id} is not parked: ${row.tries} of ${OUTBOX_MAX_TRIES} tries, last error ${row.last_error ?? "none"}; the next drain retries it`,
        ["pod check"],
      );
    if (row.last_error === "payload_invalid")
      return refuse(
        "outbox_not_parked",
        `tracker outbox row ${id} is parked on payload_invalid; a retry cannot fix its payload`,
        [],
      );
    const payload = OutboxPayload.safeParse(row.payload).data;
    const story =
      payload === undefined ? null : `story:${payload.story.external_id}`;
    const run_id =
      payload === undefined
        ? null
        : ((
            await tx.getStory(payload.story.provider, payload.story.external_id)
          )?.run_id ?? null);
    await tx.resetOutboxTries(id);
    const event = await tx.appendEvent({
      type: "outbox_retry",
      ts: input.now,
      host: input.host,
      run_id,
      task_id: null,
      dispatch_id: null,
      op_key: row.op_key,
      payload: Json.parse({
        outbox_id: id,
        story,
        key: row.op_key,
        tries: row.tries,
        reason: row.last_error,
        actor: input.actor,
      }),
      source: { kind: "command", verb: "outbox retry" },
    });
    return {
      ok: true as const,
      result: {
        outbox_id: id,
        op_key: row.op_key,
        story,
        run_id,
        tries: row.tries,
        last_error: row.last_error,
        event_id: event.id,
        nextSteps: [
          `pod check, or a re-run of the step that wrote op key ${row.op_key}, drains tracker outbox row ${id} next`,
        ],
      },
    };
  });
}
