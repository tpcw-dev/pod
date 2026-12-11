import { reservedCheck } from "../decide/reserved.ts";
import { effectiveReserved } from "../domain/policy.ts";
import type { TrackerStory } from "../ports/tracker.ts";
import { launchableStatus } from "../tracker/statuses.ts";

export interface Route {
  profile: string | null;
  moved: boolean;
  status: string;
  reason: string | null;
}

const handsOffMax = 3;

function left(profile: string | null, status: string, reason: string | null) {
  return { profile, moved: false, status, reason };
}

export function routeOf(input: {
  profile: string | null;
  policy: unknown;
  story: Pick<TrackerStory, "title" | "description" | "status">;
  points: number;
}): Route {
  const { profile, story, points } = input;
  if (profile === null) return left(null, story.status, "no active profile");
  if (profile === "standard" || profile === "hands-on")
    return left(profile, story.status, null);
  if (profile !== "hands-off")
    return left(profile, story.status, "profile has no groom route");
  if (points > handsOffMax)
    return left(profile, story.status, `points ${points} above ${handsOffMax}`);
  const [hit] = reservedCheck(effectiveReserved(input.policy), {
    category: "",
    question: story.title,
    options: [story.description ?? ""],
    spec: null,
  });
  if (hit !== undefined)
    return left(profile, story.status, `reserved ${hit.member}`);
  return { profile, moved: true, status: launchableStatus, reason: null };
}

export function routeLine(route: Route): string {
  const name = route.profile ?? "none";
  if (route.moved) return `route: ${name} moved to ${route.status}`;
  return `route: ${name} left in ${route.status}${route.reason === null ? "" : `: ${route.reason}`}`;
}
