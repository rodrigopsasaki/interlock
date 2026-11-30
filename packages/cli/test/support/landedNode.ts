import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createSystemClock } from "@phyxiusjs/clock";
import { isErr } from "@phyxiusjs/fp";
import { sharedJournalDirectory } from "face";
import { createLedger, derivation, duration, outcome, sessionRuntime, spend } from "ledger";
import { fixtureGit } from "../../../../test/support/gitFixture.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

const UNSIGNED = ["-c", "commit.gpgsign=false"] as const;

export const NOW_WALL_MS = 10_000;

export interface NodeWorktree {
  readonly graph: string;
  readonly node: string;
  readonly path: string;
  readonly branch: string;
  readonly base: string;
}

export type LeaseOn = "lapsed" | "live";
export type EndedAs = "cleared" | "held";

function git(cwd: string, args: readonly string[]): string {
  return fixtureGit([...args], { cwd, env: GIT_ENV }).trim();
}

export function addNodeWorktree(
  root: string,
  graph: string,
  node: string,
  worktreeRoot = ".worktrees",
): NodeWorktree {
  const path = join(root, worktreeRoot, node);
  const branch = `graph/${graph}/${node}`;
  const base = git(root, ["rev-parse", "HEAD"]);
  git(root, ["worktree", "add", "-b", branch, path, base]);
  return { graph, node, path, branch, base };
}

export function commitFile(directory: string, file: string, content: string): string {
  mkdirSync(dirname(join(directory, file)), { recursive: true });
  writeFileSync(join(directory, file), content);
  git(directory, ["add", "--", file]);
  git(directory, [...UNSIGNED, "commit", "--quiet", "-m", `add ${file}`]);
  return git(directory, ["rev-parse", "HEAD"]);
}

export function landByAncestry(root: string, worktree: NodeWorktree): void {
  git(root, [...UNSIGNED, "merge", "--quiet", "--no-ff", "--no-edit", worktree.branch]);
}

export function landBySquash(root: string, worktree: NodeWorktree): void {
  git(root, [...UNSIGNED, "merge", "--quiet", "--squash", worktree.branch]);
  git(root, [...UNSIGNED, "commit", "--quiet", "-m", `squash ${worktree.branch}`]);
}

export function landByPatch(root: string, worktree: NodeWorktree, head: string): void {
  commitFile(root, `moved-on-${worktree.node}.txt`, "main moved\n");
  git(root, [...UNSIGNED, "cherry-pick", head]);
}

export async function recordNode(
  root: string,
  worktree: NodeWorktree,
  head: string,
  endedAs: EndedAs,
  lease: LeaseOn,
): Promise<void> {
  const journal = await sharedJournalDirectory(root);
  const opened = await createLedger({ clock: createSystemClock(), directory: journal });
  if (isErr(opened)) throw new Error("fixture ledger did not open");
  const ledger = opened.value;
  const node = { graph: worktree.graph, id: worktree.node };
  const session = `session-${worktree.node}`;
  const receipt = {
    id: `receipt-${worktree.node}`,
    gate: "own-gate",
    commitSha: head,
    spend: spend.none(),
    duration: duration.unknown(),
    derivation: derivation.gate("own-gate", "runner@0", "fixture"),
    proof: {},
  };
  ledger.append({
    kind: "session-started",
    session: { id: session, node, runtime: sessionRuntime.unknown() },
    brief: {
      graph: worktree.graph,
      node: worktree.node,
      role: "worker",
      acceptance: "",
      gates: [],
      scope: [],
    },
    graphBaseSha: worktree.base,
  });
  ledger.append({
    kind: "lease-taken",
    node,
    session,
    expiry: NOW_WALL_MS * 1_000,
  });
  if (lease === "lapsed") ledger.append({ kind: "lease-expired", node, session });
  ledger.append({
    kind: "outcome-set",
    node,
    outcome:
      endedAs === "cleared"
        ? { kind: "cleared", receipts: [receipt] }
        : outcome.held([receipt], { kind: "decision", authority: "fixture" }, "fixture", 1),
  });
  await ledger.close();
}
