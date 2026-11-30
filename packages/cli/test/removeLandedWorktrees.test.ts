import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createSystemClock } from "@phyxiusjs/clock";
import { isErr, isOk } from "@phyxiusjs/fp";
import { sharedJournalDirectory } from "face";
import { createLedger } from "ledger";
import { ensureNodeWorktree } from "runner";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureGit } from "../../../test/support/gitFixture.ts";
import { removeLandedWorktrees } from "../src/removeLandedWorktrees.ts";
import { commitAll, gitInitFixture } from "./graph/gitFixture.ts";
import {
  addNodeWorktree,
  commitFile,
  type EndedAs,
  type LeaseOn,
  landByAncestry,
  landByPatch,
  landBySquash,
  NOW_WALL_MS,
  type NodeWorktree,
  recordNode,
} from "./support/landedNode.ts";

const runsRoot = join(import.meta.dirname, ".runs");
mkdirSync(runsRoot, { recursive: true });

let directory: string | undefined;

afterEach(() => {
  if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

function repository(): string {
  directory = mkdtempSync(join(runsRoot, "reap-"));
  gitInitFixture(directory);
  writeFileSync(
    join(directory, ".gitignore"),
    [".worktrees/", ".interlock/ledger/", ".interlock/sessions/**/screen.txt", ""].join("\n"),
  );
  commitAll(directory, "fixture content");
  return directory;
}

function branchExists(root: string, branch: string): boolean {
  try {
    fixtureGit(["rev-parse", "--verify", `refs/heads/${branch}`], { cwd: root });
    return true;
  } catch {
    return false;
  }
}

async function reap(
  root: string,
  atHand = { graph: "demo", node: "asked" },
): Promise<readonly string[]> {
  const journal = await sharedJournalDirectory(root);
  const opened = await createLedger({ clock: createSystemClock(), directory: journal });
  if (isErr(opened)) throw new Error("fixture ledger did not open");
  const narrated: string[] = [];
  await removeLandedWorktrees({
    repoRoot: root,
    worktreeRoot: ".worktrees",
    projection: opened.value.projection(),
    nowWallMs: NOW_WALL_MS,
    atHand,
    narrate: (line) => narrated.push(line),
  });
  await opened.value.close();
  return narrated;
}

async function clearedNode(
  root: string,
  node: string,
  endedAs: EndedAs = "cleared",
  lease: LeaseOn = "lapsed",
): Promise<{ readonly worktree: NodeWorktree; readonly head: string }> {
  const worktree = addNodeWorktree(root, "demo", node);
  const head = commitFile(worktree.path, `${node}.txt`, `${node}\n`);
  await recordNode(root, worktree, head, endedAs, lease);
  return { worktree, head };
}

describe("removeLandedWorktrees", () => {
  it("removes a cleared node that reached main by ancestry, keeps its branch and moves its screen to the shared root", async () => {
    const root = repository();
    const { worktree } = await clearedNode(root, "a");
    landByAncestry(root, worktree);
    const screen = join(worktree.path, ".interlock", "sessions", "demo", "a", "screen.txt");
    mkdirSync(join(worktree.path, ".interlock", "sessions", "demo", "a"), { recursive: true });
    writeFileSync(screen, "the agent's last screen\n");

    const narrated = await reap(root);

    expect(narrated).toEqual(["worktree demo/a removed: cleared and on main"]);
    expect(existsSync(worktree.path)).toBe(false);
    expect(branchExists(root, worktree.branch)).toBe(true);
    expect(
      readFileSync(join(root, ".interlock", "sessions", "demo", "a", "screen.txt"), "utf-8"),
    ).toBe("the agent's last screen\n");
  });

  it("removes a cleared node that reached main by squash", async () => {
    const root = repository();
    const { worktree } = await clearedNode(root, "a");
    landBySquash(root, worktree);

    const narrated = await reap(root);

    expect(narrated).toEqual(["worktree demo/a removed: cleared and on main"]);
    expect(existsSync(worktree.path)).toBe(false);
  });

  it("removes a cleared node that reached main by patch", async () => {
    const root = repository();
    const { worktree, head } = await clearedNode(root, "a");
    landByPatch(root, worktree, head);

    const narrated = await reap(root);

    expect(narrated).toEqual(["worktree demo/a removed: cleared and on main"]);
    expect(existsSync(worktree.path)).toBe(false);
  });

  it("keeps a cleared node that is not on main, silently", async () => {
    const root = repository();
    const { worktree } = await clearedNode(root, "a");

    expect(await reap(root)).toEqual([]);
    expect(existsSync(worktree.path)).toBe(true);
  });

  it("keeps an on-main node with an untracked file and narrates git's own reason", async () => {
    const root = repository();
    const { worktree } = await clearedNode(root, "a");
    landByAncestry(root, worktree);
    writeFileSync(join(worktree.path, "scratch.txt"), "work in progress\n");
    const screen = join(worktree.path, ".interlock", "sessions", "demo", "a", "screen.txt");
    mkdirSync(dirname(screen), { recursive: true });
    writeFileSync(screen, "still here\n");

    const narrated = await reap(root);

    expect(narrated).toHaveLength(1);
    expect(narrated[0]).toMatch(/^worktree demo\/a kept: .*contains modified or untracked files/);
    expect(existsSync(join(worktree.path, "scratch.txt"))).toBe(true);
    expect(readFileSync(screen, "utf-8")).toBe("still here\n");
  });

  it("keeps an on-main node with a modified tracked file", async () => {
    const root = repository();
    const { worktree } = await clearedNode(root, "a");
    landByAncestry(root, worktree);
    writeFileSync(join(worktree.path, "a.txt"), "edited since\n");
    const screen = join(worktree.path, ".interlock", "sessions", "demo", "a", "screen.txt");
    mkdirSync(dirname(screen), { recursive: true });
    writeFileSync(screen, "still here\n");

    const narrated = await reap(root);

    expect(narrated).toHaveLength(1);
    expect(narrated[0]).toContain("worktree demo/a kept: ");
    expect(readFileSync(join(worktree.path, "a.txt"), "utf-8")).toBe("edited since\n");
    expect(readFileSync(screen, "utf-8")).toBe("still here\n");
  });

  it("keeps a node whose outcome is held even when its commit is on main", async () => {
    const root = repository();
    const { worktree } = await clearedNode(root, "a", "held");
    landByAncestry(root, worktree);

    expect(await reap(root)).toEqual([]);
    expect(existsSync(worktree.path)).toBe(true);
  });

  it("keeps a node that holds a live lease", async () => {
    const root = repository();
    const { worktree } = await clearedNode(root, "a", "cleared", "live");
    landByAncestry(root, worktree);

    expect(await reap(root)).toEqual([]);
    expect(existsSync(worktree.path)).toBe(true);
  });

  it("keeps the node the verb was asked to work", async () => {
    const root = repository();
    const { worktree } = await clearedNode(root, "a");
    landByAncestry(root, worktree);

    expect(await reap(root, { graph: "demo", node: "a" })).toEqual([]);
    expect(existsSync(worktree.path)).toBe(true);
  });

  it("brings a removed node's worktree back from its kept branch when it is run again", async () => {
    const root = repository();
    const { worktree, head } = await clearedNode(root, "a");
    landByAncestry(root, worktree);
    await reap(root);
    expect(existsSync(worktree.path)).toBe(false);

    const main = fixtureGit(["rev-parse", "HEAD"], { cwd: root }).trim();
    const again = ensureNodeWorktree(root, worktree.path, main, worktree.branch);

    expect(isOk(again)).toBe(true);
    expect(existsSync(join(worktree.path, ".git"))).toBe(true);
    expect(readFileSync(join(worktree.path, "a.txt"), "utf-8")).toBe("a\n");
    expect(() =>
      fixtureGit(["merge-base", "--is-ancestor", head, "HEAD"], { cwd: worktree.path }),
    ).not.toThrow();
  });

  it("leaves a worktree that is already gone as nothing to report", async () => {
    const root = repository();
    const { worktree } = await clearedNode(root, "a");
    landByAncestry(root, worktree);
    rmSync(worktree.path, { recursive: true, force: true });

    expect(await reap(root)).toEqual([]);
  });
});
