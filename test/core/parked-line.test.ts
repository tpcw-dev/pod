import { expect, test } from "vitest";
import type { OutboxRow } from "../../src/core/domain/ledger.ts";
import { parkedLine, parkedRemedy } from "../../src/core/tracker/outbox.ts";

const parked = (last_error: string | null): OutboxRow => ({
  id: 285,
  op_key: "close:abc",
  target: "tracker",
  payload: null,
  tries: 5,
  last_error,
  acked_at: null,
  readback: null,
});

test("a parked row that a retry can fix names pod outbox retry with its id", () => {
  expect(parkedRemedy(285, "readback_failed")).toBe(
    "fix the cause, then run pod outbox retry 285",
  );
  expect(parkedLine(parked("readback_failed"))).toBe(
    "tracker outbox row 285 parked after 5 tries: readback_failed; fix the cause, then run pod outbox retry 285",
  );
  expect(parkedLine(parked(null))).toBe(
    "tracker outbox row 285 parked after 5 tries: no error recorded; fix the cause, then run pod outbox retry 285",
  );
});

test("a payload_invalid row says a retry cannot fix its payload and does not name the verb", () => {
  expect(parkedRemedy(285, "payload_invalid")).toBe(
    "a retry cannot fix its payload",
  );
  expect(parkedLine(parked("payload_invalid"))).toBe(
    "tracker outbox row 285 parked after 5 tries: payload_invalid; a retry cannot fix its payload",
  );
});
