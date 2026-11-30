import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isErr } from "@phyxiusjs/fp";
import { type ClearedHead, clearedHeadFor, mainLineReader, sharedRootDirectory } from "face";
import { type LedgerProjection, leaseIsLive, nodeKey } from "ledger";
import {
  keepScreenSnapshot,
  type ListedWorktree,
  listWorktrees,
  removeCleanWorktree,
} from "runner";

export interface NodeAtHand {
  readonly graph: string;
  readonly node: string;
}

export interface RemoveLandedWorktreesInput {
  readonly repoRoot: string;
  readonly worktreeRoot: string;
  readonly projection: LedgerProjection;
  readonly nowWallMs: number;
  readonly atHand: NodeAtHand;
  readonly narrate: (line: string) => void;
}

interface Candidate extends NodeAtHand {
  readonly path: string;
  readonly head: ClearedHead;
}

const NODE_BRANCH_PREFIX = "graph/";

function nodeOf(
  listed: ListedWorktree,
  nodesRoot: string,
): { readonly graph: string; readonly node: string } | undefined {
  if (listed.branch === undefined || !listed.branch.startsWith(NODE_BRANCH_PREFIX))
    return undefined;
  const [graph, ...rest] = listed.branch.slice(NODE_BRANCH_PREFIX.length).split("/");
  const node = rest.join("/");
  if (graph === undefined || graph.length === 0 || node.length === 0) return undefined;
  try {
    const expected = realpathSync(join(nodesRoot, node));
    return realpathSync(listed.path) === expected ? { graph, node } : undefined;
  } catch {
    return undefined;
  }
}

function reasonOf(because: string): string {
  const lines = because
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return (lines.at(-1) ?? because).replace(/^fatal: /, "");
}

export async function removeLandedWorktrees(input: RemoveLandedWorktreesInput): Promise<void> {
  const { repoRoot, projection, atHand, narrate } = input;
  const listed = listWorktrees(repoRoot);
  if (isErr(listed)) return;
  const nodesRoot = join(repoRoot, input.worktreeRoot);
  const candidates: Candidate[] = [];
  for (const worktree of listed.value) {
    const found = nodeOf(worktree, nodesRoot);
    if (found === undefined) continue;
    if (found.graph === atHand.graph && found.node === atHand.node) continue;
    const outcome = projection.nodes.get(nodeKey({ graph: found.graph, id: found.node }))?.outcome;
    if (outcome?.kind !== "cleared") continue;
    const held = [...projection.sessions.values()].some(
      (session) =>
        session.node.graph === found.graph &&
        session.node.id === found.node &&
        leaseIsLive(session, input.nowWallMs),
    );
    if (held) continue;
    candidates.push({
      ...found,
      path: worktree.path,
      head: clearedHeadFor(found.graph, found.node, outcome, projection),
    });
  }
  if (candidates.length === 0) return;

  const landed = await mainLineReader(repoRoot).read(candidates.map((candidate) => candidate.head));
  const sharedRoot = await sharedRootDirectory(repoRoot);
  for (const candidate of candidates) {
    if (landed(candidate.head).kind !== "on-main") continue;
    const name = `${candidate.graph}/${candidate.node}`;
    const kept = await keepScreenSnapshot(
      candidate.path,
      sharedRoot,
      candidate.graph,
      candidate.node,
    );
    if (isErr(kept)) {
      narrate(`worktree ${name} kept: ${kept.error}`);
      continue;
    }
    const removed = removeCleanWorktree(repoRoot, candidate.path);
    if (isErr(removed)) {
      const because =
        removed.error.kind === "git-failed" ? removed.error.because : removed.error.kind;
      narrate(`worktree ${name} kept: ${reasonOf(because)}`);
      continue;
    }
    narrate(`worktree ${name} removed: cleared and on main`);
  }
}
