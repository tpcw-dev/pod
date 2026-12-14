import { z } from "zod";
import { retryOutbox } from "../core/tracker/retry.ts";
import { openDatabase } from "./database.ts";
import { PodError, exitFor } from "./errors.ts";
import { readHostProfile } from "./host-profile.ts";
import { actorOf, writerOf } from "./identity.ts";

export const OutboxRetryInput = z.strictObject({
  args: z.tuple([z.string().regex(/^[1-9][0-9]*$/u)]),
});
type OutboxRetryInput = z.infer<typeof OutboxRetryInput>;

export const OutboxRetryOutput = z.object({
  outbox_id: z.int(),
  op_key: z.string(),
  story: z.string().nullable(),
  run_id: z.string().nullable(),
  tries: z.int(),
  last_error: z.string().nullable(),
  event_id: z.int(),
  nextSteps: z.array(z.string()),
});
type OutboxRetryOutput = z.infer<typeof OutboxRetryOutput>;

export async function outboxRetryVerb(
  input: OutboxRetryInput,
): Promise<OutboxRetryOutput> {
  const host = readHostProfile();
  const connection = await openDatabase(host);
  try {
    const db = connection.db;
    const identity = await writerOf(db, host, process.env, null);
    const outcome = await retryOutbox(db, {
      id: Number(input.args[0]),
      actor: actorOf(identity),
      host: host.hostId,
      now: new Date(),
    });
    if (!outcome.ok)
      throw new PodError(
        outcome.refusal.code,
        exitFor(outcome.refusal.code),
        outcome.refusal.message,
        outcome.refusal.nextSteps,
      );
    return outcome.result;
  } finally {
    await connection.close();
  }
}
