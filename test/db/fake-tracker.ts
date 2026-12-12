import type {
  ListedStory,
  StoryRef,
  TrackerComment,
  TrackerMethod,
  TrackerPort,
  TrackerReceipt,
  TrackerStory,
} from "../../src/core/ports/tracker.ts";

export interface FakeTracker extends TrackerPort {
  calls: string[];
  comments: TrackerComment[];
  story: TrackerStory;
  failReadbacks: number[];
  dropPost: boolean;
  postLands: boolean;
  failRead: boolean;
  failStatus: boolean;
  statuses: string[];
  listings: Record<string, ListedStory[]>;
  failList: string[];
}

export function listedStory(over: Partial<ListedStory> = {}): ListedStory {
  return {
    ref: { provider: "linear", external_id: "S-1" },
    title: "Story S-1",
    size: "s",
    points: 2,
    stageLabel: "impl",
    driverLabel: "jako",
    labels: ["stage:impl", "driver:jako"],
    priority: 3,
    milestone: null,
    blockers: [],
    kickoffLine: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    ...over,
  };
}

export function trackerStory(over: Partial<TrackerStory> = {}): TrackerStory {
  return {
    ref: { provider: "linear", external_id: "S-1" },
    title: "Story S-1",
    stageLabel: "impl",
    size: "s",
    points: 2,
    kickoffLine: null,
    kickoffText: null,
    status: "Backlog",
    statusType: "backlog",
    description: null,
    parent: null,
    changedBy: { estimate: null, description: null },
    ...over,
  };
}

function receipt<T>(
  verb: TrackerMethod,
  result: T | null,
  error: string | null = null,
): TrackerReceipt<T> {
  return {
    verb,
    ok: error === null,
    result,
    raw: null,
    error,
    requestId: null,
  };
}

export function fakeTracker(story: TrackerStory = trackerStory()): FakeTracker {
  let readbacks = 0;
  const fake: FakeTracker = {
    calls: [],
    comments: [],
    story,
    failReadbacks: [],
    dropPost: false,
    postLands: true,
    failRead: false,
    failStatus: false,
    statuses: [],
    listings: {},
    failList: [],
    listStories(query) {
      fake.calls.push(`listStories:${query.project}`);
      if (fake.failList.includes(query.project))
        return Promise.resolve(
          receipt<ListedStory[]>("listStories", null, "list_incomplete"),
        );
      return Promise.resolve(
        receipt("listStories", [...(fake.listings[query.project] ?? [])]),
      );
    },
    readStory(ref: StoryRef) {
      fake.calls.push("readStory");
      if (fake.failRead)
        return Promise.resolve(
          receipt<TrackerStory>("readStory", null, "timeout"),
        );
      return Promise.resolve(
        receipt<TrackerStory>(
          "readStory",
          ref.external_id === fake.story.ref.external_id ? fake.story : null,
        ),
      );
    },
    readComment(ref) {
      fake.calls.push("readComment");
      const found = fake.comments.find(
        (comment) => comment.ref.comment_id === ref.comment_id,
      );
      return Promise.resolve(
        receipt<TrackerComment>(
          "readComment",
          found ?? null,
          found === undefined ? "not_found" : null,
        ),
      );
    },
    postComment(req) {
      fake.calls.push("postComment");
      const ref = { ...req.story, comment_id: `c-${fake.comments.length + 1}` };
      if (fake.postLands)
        fake.comments.push({
          ref,
          authorId: "bot",
          body: req.body,
          editedAt: null,
        });
      return Promise.resolve(
        fake.dropPost
          ? receipt<typeof ref>("postComment", null, "dropped")
          : receipt("postComment", ref),
      );
    },
    setStatus(req) {
      fake.calls.push("setStatus");
      if (fake.failRead || fake.failStatus)
        return Promise.resolve(
          receipt<{ story: TrackerStory }>("setStatus", null, "timeout"),
        );
      if (fake.story.statusType === "canceled")
        return Promise.resolve(
          receipt("setStatus", { story: fake.story }, "canceled_by_human"),
        );
      fake.calls.push("setStatus:mutation");
      fake.statuses.push(req.status);
      fake.story = { ...fake.story, status: req.status, statusType: "started" };
      return Promise.resolve(receipt("setStatus", { story: fake.story }));
    },
    setEstimate(req) {
      fake.calls.push("setEstimate");
      if (fake.failRead)
        return Promise.resolve(
          receipt<{ story: TrackerStory }>("setEstimate", null, "timeout"),
        );
      fake.story = { ...fake.story, points: req.points };
      return Promise.resolve(receipt("setEstimate", { story: fake.story }));
    },
    readback() {
      fake.calls.push("readback");
      readbacks += 1;
      if (fake.failReadbacks.includes(readbacks))
        return Promise.resolve(
          receipt<never>("readback", null, "readback_incomplete"),
        );
      return Promise.resolve(
        receipt("readback", {
          kind: "story" as const,
          story: fake.story,
          comments: [...fake.comments],
        }),
      );
    },
  };
  return fake;
}
