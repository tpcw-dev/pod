export interface TranscriptQuery {
  harness: string;
  worktree: string;
  dispatchId: string;
}

export type TranscriptFind =
  | { kind: "found"; session_id: string; path: string }
  | { kind: "none" }
  | { kind: "unknown_harness" }
  | { kind: "many"; count: number };

/** Finds the one session the harness wrote for a Dispatch on this host; it returns no transcript content. */
export interface TranscriptFinder {
  find(query: TranscriptQuery): Promise<TranscriptFind>;
}
