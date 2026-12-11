/**
 * Reads logs/pauses.jsonl, which every real call adds to, and shows what each choice of the two
 * waits would have cost on the speech actually heard:
 *
 *   npm run pauses
 *
 * A "pause" row is a gap between words after which the person went on talking. A wait shorter than
 * that gap ends their turn too early; an early start shorter than it prepares a reply for nothing.
 */
import { existsSync, readFileSync } from "node:fs";

const file = "logs/pauses.jsonl";
if (!existsSync(file)) {
  console.log("No pauses recorded yet. They are recorded during real calls.");
  process.exit(0);
}
type Row = { party: string; lang?: string; kind: "pause" | "turn"; ms?: number };
const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
const groups = new Map<string, Row[]>();
for (const r of rows) {
  const key = `${r.party} ${(r.lang ?? "?").slice(0, 2)}`;
  groups.set(key, [...(groups.get(key) ?? []), r]);
}
for (const [key, list] of groups) {
  const pauses = list.filter((r) => r.kind === "pause").map((r) => r.ms!);
  // A turn that was cut and then continued was handed over twice; count it once.
  const turns = Math.max(1, list.filter((r) => r.kind === "turn").length);
  console.log(`\n${key}: ${turns} turns, ${pauses.length} pauses of a quarter second or more inside them`);
  if (pauses.length < 20) console.log("  (too few to trust: treat these numbers as a first look)");
  console.log("  wait    turns cut short     replies prepared for nothing, per turn");
  for (const t of [300, 500, 700, 900, 1200, 1500, 2000, 2500]) {
    const longer = pauses.filter((p) => p > t).length;
    console.log(`  ${(t / 1000).toFixed(1)}s    ${String(longer).padStart(3)} (${((100 * longer) / turns).toFixed(0).padStart(3)}%)          ${(longer / turns).toFixed(2)}`);
  }
}
console.log("\nRead the first column as the wait that ends a turn (TURN_PAUSE_MS) and the second as the early start (TURN_EARLY_MS).");
