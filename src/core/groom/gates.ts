import { z } from "zod";
import { refuse, type Refused } from "../domain/outcome.ts";
import { gateOf } from "../gate/receipt.ts";
import type { StoryRef } from "../ports/tracker.ts";
import { ProcessValue } from "../process/schema.ts";

export type GateType = "AQA" | "HQA";

export interface ProposedGate {
  gate: string;
  type: GateType | null;
  keeper: string | null;
  source: "process" | "profile" | StoryRef;
}

export type GateRow = [gate: string, type: string, keeper: string];

const separator = /^[\s|:-]*-[\s|:-]*$/;
const liftedKeeper = "decision-pair";

function section(description: string, name: string): string {
  const lines = description.split("\n");
  const start = lines.findIndex((line) =>
    new RegExp(`^##\\s+${name}\\s*$`).test(line),
  );
  if (start === -1) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^##\s/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n");
}

function cells(row: string): string[] {
  return row
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) =>
      cell
        .trim()
        .replace(/^[*`]+|[*`]+$/g, "")
        .trim(),
    );
}

interface Table {
  columns: Record<string, number>;
  rows: string[][];
}

function table(text: string, required: readonly string[]): Table | null {
  const lines = text.split("\n").filter((line) => line.trim().startsWith("|"));
  const [first, ...rest] = lines;
  if (first === undefined) return null;
  const header = cells(first).map((cell) => cell.toLowerCase());
  if (!required.every((column) => header.includes(column))) return null;
  const columns = Object.fromEntries(
    header.map((name, index) => [name, index] as const).reverse(),
  );
  return {
    columns,
    rows: rest.filter((line) => !separator.test(line)).map(cells),
  };
}

function typeOf(cell: string | undefined): GateType | null {
  return cell === "AQA" || cell === "HQA" ? cell : null;
}

export function childGates(
  description: string | null,
  source: StoryRef,
): ProposedGate[] {
  if (description === null) return [];
  const found = table(section(description, "Child gates"), [
    "gate",
    "gatekeeper",
    "status",
  ]);
  if (found === null) return [];
  const gate = found.columns["gate"] ?? 0;
  const keeper = found.columns["gatekeeper"] ?? 0;
  const type = found.columns["type"];
  return found.rows
    .filter((row) => gate < row.length)
    .map((row) => ({
      gate: row[gate] ?? "",
      type: type === undefined ? null : typeOf(row[type]),
      keeper: row[keeper] ?? null,
      source,
    }));
}

/** The description's own `## Gates` rows as sorted [gate, type, keeper], or null with no readable table. */
export function gateRows(description: string | null): GateRow[] | null {
  if (description === null) return null;
  const found = table(section(description, "Gates"), [
    "gate",
    "type",
    "gatekeeper",
  ]);
  if (found === null) return null;
  const gate = found.columns["gate"] ?? 0;
  const type = found.columns["type"] ?? 0;
  const keeper = found.columns["gatekeeper"] ?? 0;
  return found.rows
    .filter((row) => Math.max(gate, type, keeper) < row.length)
    .map((row): GateRow => [
      (row[gate] ?? "").toLowerCase(),
      row[type] ?? "",
      row[keeper] ?? "",
    ])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

export function sameRows(
  a: readonly GateRow[] | null,
  b: readonly GateRow[] | null,
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const Profiles = z.looseObject({
  profiles: z
    .record(
      z.string(),
      z.looseObject({ replaces: z.record(z.string(), z.unknown()).nullish() }),
    )
    .nullish(),
});

function replacesOf(policy: unknown, profile: string | null): string[] {
  if (profile === null) return [];
  const profiles = Profiles.safeParse(policy).data?.profiles ?? {};
  return Object.keys(profiles[profile]?.replaces ?? {});
}

function processGates(
  process: unknown,
  policy: unknown,
  profile: string | null,
): ProposedGate[] {
  const parsed = ProcessValue.safeParse(process);
  if (!parsed.success) return [];
  const lifted = replacesOf(policy, profile);
  return parsed.data.steps.flatMap((step): ProposedGate[] => {
    if (step.gate === undefined) return [];
    if (lifted.includes(step.gate))
      return [
        {
          gate: step.gate,
          type: "AQA",
          keeper: liftedKeeper,
          source: "profile",
        },
      ];
    const keeper = gateOf(policy, step.gate);
    return [
      {
        gate: step.gate,
        type: keeper?.type ?? null,
        keeper: keeper?.keeper ?? null,
        source: "process",
      },
    ];
  });
}

export interface GateChain {
  ref: StoryRef;
  description: string | null;
}

export function resolveGates(input: {
  process: unknown;
  policy: unknown;
  profile: string | null;
  chain: readonly GateChain[];
}): { ok: true; gates: ProposedGate[] } | Refused {
  const seen = new Set<string>();
  const gates: ProposedGate[] = [];
  for (const gate of [
    ...processGates(input.process, input.policy, input.profile),
    ...input.chain.flatMap((link) => childGates(link.description, link.ref)),
  ]) {
    const key = gate.gate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    gates.push(gate);
  }
  if (gates.length === 0)
    return refuse(
      "gates_empty",
      "the proposal has no gate: the selected process names none and no ## Child gates row applies",
      ["add a ## Child gates table to the Story, its story, or its epic"],
    );
  return { ok: true, gates };
}

export function sourceText(source: ProposedGate["source"]): string {
  return typeof source === "string" ? source : `story:${source.external_id}`;
}

export function gateTriples(
  gates: readonly ProposedGate[],
): [string, string | null, string | null][] {
  return gates.map((gate) => [gate.gate, gate.type, gate.keeper]);
}
