import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createControlledClock } from "@phyxiusjs/clock";
import { err, isOk, ok, unwrap } from "@phyxiusjs/fp";
import { debriefFilePath, defaultRoleTable, readBriefFile } from "debrief";
import { sharedJournalDirectory } from "face";
import {
  createLedger,
  isLedgerEvent,
  type LedgerEvent,
  type Outcome,
  outcome,
  sessionRuntime,
} from "ledger";
import type { Runtime } from "runner";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureGit } from "../../../test/support/gitFixture.ts";
import {
  type FakeSubstrateServer,
  startFakeSubstrateServer,
} from "../../substrate/test/support/fakeSubstrateServer.ts";
import { runGraphApprove } from "../src/graph/approve.ts";
import { runNodeReset } from "../src/node/reset.ts";
import { runInterlockRun } from "../src/run.ts";
import { runInterlockSweep } from "../src/sweep.ts";
import { commitAll, commitPath, gitInitFixture } from "./graph/gitFixture.ts";
import { addNodeWorktree, commitFile, landByAncestry, recordNode } from "./support/landedNode.ts";
import { slowIntegration } from "./support/slowIntegration.ts";

const runsRoot = join(import.meta.dirname, ".runs");
mkdirSync(runsRoot, { recursive: true });

let directory: string | undefined;
let server: FakeSubstrateServer | undefined;
const savedRuntimesEnv = process.env["INTERLOCK_RUNTIMES"];

afterEach(async () => {
  if (server !== undefined) await server.close();
  server = undefined;
  if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
  if (savedRuntimesEnv === undefined) delete process.env["INTERLOCK_RUNTIMES"];
  else process.env["INTERLOCK_RUNTIMES"] = savedRuntimesEnv;
});

function localYamlFor(address: string, sendRepository: boolean): string {
  return localYaml.replace(
    "  address: none",
    `  address: ${address}\n  send_repository: ${sendRepository}`,
  );
}

function setOrigin(cwd: string): void {
  fixtureGit(["remote", "add", "origin", "git@forge.example:owner/name.git"], { cwd });
}

async function approve(cwd: string): Promise<void> {
  await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });
}

const graphYaml = [
  "interlock: graph@v0",
  "id: demo",
  "gates:",
  "  - id: approved",
  "    kind: human",
  "nodes:",
  "  - id: a",
  "    acceptance: a trivial node",
  "    depends_on: []",
  "    gates:",
  "      - id: own-gate",
  "        kind: command",
  '        run: "true"',
  "",
].join("\n");

const graphYamlWithExpectOutput = [
  "interlock: graph@v0",
  "id: demo",
  "gates:",
  "  - id: approved",
  "    kind: human",
  "nodes:",
  "  - id: a",
  "    acceptance: a trivial node",
  "    depends_on: []",
  "    gates:",
  "      - id: own-gate",
  "        kind: command",
  '        run: "true"',
  "        expect_output: 'Tests +[1-9][0-9]* passed'",
  "",
].join("\n");

const graphYamlWithBadPlaceholder = [
  "interlock: graph@v0",
  "id: demo",
  "gates:",
  "  - id: approved",
  "    kind: human",
  "nodes:",
  "  - id: a",
  "    acceptance: a trivial node",
  "    depends_on: []",
  "    gates:",
  "      - id: own-gate",
  "        kind: command",
  '        run: "echo {bogus}"',
  "",
].join("\n");

const configYaml = [
  "interlock: config@v0",
  "standing_gates:",
  "  - id: standing",
  "    kind: command",
  '    run: "true"',
  "",
].join("\n");

const localYaml = [
  "interlock: local@v0",
  "runtime:",
  "  kind: claude",
  "  args: []",
  "worktree_root: .worktrees",
  "lease_ms: 60000",
  "run_timeout_ms: 5000",
  "substrate:",
  "  address: none",
  "",
].join("\n");

// The gates, scope and acceptance here are engineered to exactly match what the runner will
// compute as authoritative for the "demo"/"a" fixture below (standing gate "standing" then the
// node's own "own-gate"; scope is every file the fixture commits; the node's acceptance quoted),
// so the happy-path tests below see no gate, scope or acceptance narration from the rewrite.
// Tests that add files or gates of their own will.
const demoBriefV1 = [
  "---",
  "interlock: brief@v1",
  "graph: demo",
  "node: a",
  "role: worker",
  "gates:",
  "  - id: standing",
  "    kind: command",
  '    run: "true"',
  "  - id: own-gate",
  "    kind: command",
  '    run: "true"',
  "scope:",
  "  - .interlock/config.yaml",
  "  - .interlock/graphs/demo.yaml",
  "  - .interlock/local.yaml",
  "  - .interlock/sessions/demo/a/brief.md",
  "substrate:",
  "  address: none",
  "---",
  "",
  "# brief",
  "",
  "## Acceptance (verbatim from the graph)",
  "",
  "> a trivial node",
  "",
].join("\n");

const localYamlWithStartupAnswers = [
  "interlock: local@v0",
  "runtime:",
  "  kind: claude",
  "  args: []",
  "  startup_answers:",
  '    - matches: "trust this project"',
  "      keys:",
  "        - Down",
  "        - Enter",
  "worktree_root: .worktrees",
  "lease_ms: 60000",
  "run_timeout_ms: 5000",
  "substrate:",
  "  address: none",
  "",
].join("\n");

function localYamlWithWorktreeSetup(...commands: readonly string[]): string {
  return [
    "interlock: local@v0",
    "runtime:",
    "  kind: claude",
    "  args: []",
    "worktree_root: .worktrees",
    "worktree_setup:",
    ...commands.map((command) => `  - "${command}"`),
    "lease_ms: 60000",
    "run_timeout_ms: 5000",
    "substrate:",
    "  address: none",
    "",
  ].join("\n");
}

function fixture(
  options: {
    readonly withLocal?: boolean;
    readonly withBrief?: boolean;
    readonly localYaml?: string;
    readonly graphYaml?: string;
    readonly ignoreWorktrees?: boolean;
  } = {},
): string {
  directory = mkdtempSync(join(runsRoot, "run-"));
  process.env["INTERLOCK_RUNTIMES"] = join(directory, "does-not-exist.yaml");
  mkdirSync(join(directory, ".interlock", "graphs"), { recursive: true });
  writeFileSync(
    join(directory, ".interlock", "graphs", "demo.yaml"),
    options.graphYaml ?? graphYaml,
  );
  writeFileSync(join(directory, ".interlock", "config.yaml"), configYaml);
  if (options.withLocal !== false) {
    writeFileSync(join(directory, ".interlock", "local.yaml"), options.localYaml ?? localYaml);
  }
  if (options.withBrief !== false) {
    mkdirSync(join(directory, ".interlock", "sessions", "demo", "a"), {
      recursive: true,
    });
    writeFileSync(join(directory, ".interlock", "sessions", "demo", "a", "brief.md"), demoBriefV1);
  }
  if (options.ignoreWorktrees === true)
    writeFileSync(join(directory, ".gitignore"), ".worktrees/\n");
  gitInitFixture(directory);
  commitAll(directory, "fixture content");
  return directory;
}

function headSha(cwd: string): string {
  return fixtureGit(["rev-parse", "HEAD"], { cwd }).trim();
}

// The brief commit's short sha is nondeterministic per run; splits it out of a narrated line
// array so the rest can still be compared exactly.
function extractBriefCommitLine(lines: readonly string[]): {
  readonly rest: readonly string[];
  readonly briefCommitLine: string | undefined;
} {
  const index = lines.findIndex((line) => line.startsWith("brief committed "));
  if (index === -1) return { rest: lines, briefCommitLine: undefined };
  return {
    rest: [...lines.slice(0, index), ...lines.slice(index + 1)],
    briefCommitLine: lines[index],
  };
}

function stubRuntime(): Runtime {
  return {
    openPane: () => Promise.resolve(ok({ id: "pane-1" })),
    startAgent: (pane) => Promise.resolve(ok({ id: "agent-1", pane })),
    reportIdentity: () => Promise.resolve(ok(undefined)),
    prompt: () => Promise.resolve(ok(undefined)),
    // A fixture whose worktree never carries a debrief keeps R1's grace window open forever
    // once it is armed: the only status this wait can ever return is "working", so mirroring
    // herdr's own answer here (a timeout, exactly as an unresumed grace window elapsing for
    // real) is what lets a fixture that never finishes still settle instead of spinning.
    waitUntil: (_agent, until, timeoutMs) =>
      until.length === 1 && until[0] === "working"
        ? Promise.resolve(err({ kind: "timeout", until, timeoutMs, status: "idle" }))
        : Promise.resolve(ok("idle")),
    read: () => Promise.resolve(ok("")),
    sendKeys: () => Promise.resolve(ok(undefined)),
    sendPaneKeys: () => Promise.resolve(ok(undefined)),
    closePane: () => Promise.resolve(ok(undefined)),
    observe: () =>
      Promise.resolve(
        ok({
          attempt: () => ({
            agentStatus: "idle",
            pane: { state: "known", address: "pane-1" },
            liveWork: () => Promise.resolve({ state: "none" }),
          }),
        }),
      ),
  };
}

// A worktree that is genuinely finished (clean tree, debrief committed) by the time it settles
// judges at once, exactly as R1 asks: this makes a stubbed runtime represent that honestly
// instead of leaving every fixture's worktree permanently "unfinished" by omission.
function writeDebrief(worktreePath: string, graph: string, node: string): void {
  const path = debriefFilePath(worktreePath, graph, node);
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "interlock: debrief@v2\n");
  commitPath(
    worktreePath,
    join(".interlock", "sessions", graph, node, "debrief.yaml"),
    "chore: fixture debrief",
  );
}

function finishedWaitUntil(worktreePath: string): Runtime["waitUntil"] {
  return (agent, until, timeoutMs) => {
    writeDebrief(worktreePath, "demo", "a");
    return stubRuntime().waitUntil(agent, until, timeoutMs);
  };
}

describe("interlock run", () => {
  it("binds an enabled origin through run's actual context client", async () => {
    server = await startFakeSubstrateServer();
    server.responseFor("context", { items: [], vocabulary: "reference@v1" });
    const cwd = fixture({ localYaml: localYamlFor(server.url, true) });
    setOrigin(cwd);
    await approve(cwd);
    const worktree = join(cwd, ".worktrees", "a");

    await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime: { ...stubRuntime(), waitUntil: finishedWaitUntil(worktree) },
    });

    expect(server.calls[0]?.body).toMatchObject({
      repository: {
        owner: "owner",
        name: "name",
        origin_url: "ssh://forge.example/owner/name.git",
      },
    });
  });

  it("keeps run's context body legacy when a valid origin is default-off", async () => {
    server = await startFakeSubstrateServer();
    server.responseFor("context", { items: [], vocabulary: "reference@v1" });
    const cwd = fixture({ localYaml: localYamlFor(server.url, false) });
    setOrigin(cwd);
    await approve(cwd);
    const worktree = join(cwd, ".worktrees", "a");

    await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime: { ...stubRuntime(), waitUntil: finishedWaitUntil(worktree) },
    });

    expect(server.calls[0]?.body).toEqual({
      node: { graph: "demo", id: "a" },
      scope: expect.any(Array),
      role: "worker",
    });
  }, 17_000);

  it("refuses without a graph and node", async () => {
    const result = await runInterlockRun([]);
    expect(result.exitCode).not.toBe(0);
    expect(result.message).toContain("interlock run");
  });

  it("refuses a graph that has no file on disk", async () => {
    directory = mkdtempSync(join(runsRoot, "run-"));
    process.env["INTERLOCK_RUNTIMES"] = join(directory, "does-not-exist.yaml");
    mkdirSync(join(directory, ".interlock", "graphs"), { recursive: true });
    writeFileSync(join(directory, ".interlock", "config.yaml"), configYaml);
    writeFileSync(join(directory, ".interlock", "local.yaml"), localYaml);
    gitInitFixture(directory);
    commitAll(directory, "fixture content");

    const result = await runInterlockRun(["demo", "a"], { cwd: directory });
    expect(result.exitCode).not.toBe(0);
    expect(result.message).toContain("no such file");
  });

  it("refuses without local.yaml, naming the fields", async () => {
    const cwd = fixture({ withLocal: false });
    const result = await runInterlockRun(["demo", "a"], { cwd });
    expect(result.exitCode).not.toBe(0);
    expect(result.message).toContain("local.yaml");
    expect(result.message).toContain("worktree_root");
  });

  it("refuses a graph that has not been approved", async () => {
    const cwd = fixture();
    const result = await runInterlockRun(["demo", "a"], { cwd });
    expect(result.exitCode).not.toBe(0);
    expect(result.message).toContain("not approved");
  });

  it("refuses a node that is not declared on the graph", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });
    const result = await runInterlockRun(["demo", "no-such-node"], { cwd });
    expect(result.exitCode).not.toBe(0);
    expect(result.message).toContain("no-such-node");
  });

  it("refuses a node with no brief, without leasing it", async () => {
    const cwd = fixture({ withBrief: false });
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });
    const journalBefore = readFileSync(join(cwd, ".interlock", "ledger", "journal.jsonl"), "utf-8");

    const result = await runInterlockRun(["demo", "a"], { cwd });
    expect(result.exitCode).not.toBe(0);
    expect(result.message).toContain("no brief");
    const journalAfter = readFileSync(join(cwd, ".interlock", "ledger", "journal.jsonl"), "utf-8");
    expect(journalAfter).toBe(journalBefore);
  });

  it("refuses a brief@v0 node with the exact sentence, leaving the lease unrenewed", async () => {
    const cwd = fixture({ withBrief: false });
    mkdirSync(join(cwd, ".interlock", "sessions", "demo", "a"), {
      recursive: true,
    });
    writeFileSync(
      join(cwd, ".interlock", "sessions", "demo", "a", "brief.md"),
      "# Brief · node `a` · graph `demo`\n",
    );
    commitAll(cwd, "add a legacy brief");
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime: stubRuntime(),
    });

    expect(result.exitCode).toBe(1);
    expect(result.message).toBe(
      "brief refused: brief for demo/a is brief@v0; the runner requires brief@v1; add front matter",
    );
  }, 30_000);

  it("leases, worktrees, drives the injected runtime and gates a real node end to end, closing the pane on clear", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    let closed = false;
    const runtime: Runtime = {
      ...stubRuntime(),
      closePane: () => {
        closed = true;
        return Promise.resolve(ok(undefined));
      },
    };

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
    });

    expect(result.exitCode).toBe(0);
    expect(result.message).toContain("cleared");
    expect(existsSync(join(cwd, ".worktrees", "a"))).toBe(true);
    expect(closed).toBe(true);
  }, 30_000);

  it("appends a session-narrated event for every line narrated once the session exists", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime: stubRuntime(),
      narrate: (line) => lines.push(line),
    });
    expect(result.exitCode).toBe(0);

    const journal = readFileSync(join(cwd, ".interlock", "ledger", "journal.jsonl"), "utf-8");
    const events = journal
      .trim()
      .split("\n")
      .map((line): unknown => JSON.parse(line))
      .filter(isLedgerEvent);
    const started = events.find((event) => event.kind === "session-started");
    if (started === undefined || started.kind !== "session-started") {
      throw new Error("expected a session-started event in the journal");
    }
    const narrated = events.filter((event) => event.kind === "session-narrated");
    expect(narrated.length).toBe(lines.length);
    expect(narrated.every((event) => event.session === started.session.id)).toBe(true);
    expect(narrated.map((event) => event.line)).toEqual(lines);
    expect(narrated.every((event) => typeof event.at === "number")).toBe(true);
  }, 30_000);

  it("holds a node whose gate command exits zero but its output does not match the graph's declared expect_output, leaving the pane open", async () => {
    const cwd = fixture({ graphYaml: graphYamlWithExpectOutput });
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    let closed = false;
    const runtime: Runtime = {
      ...stubRuntime(),
      closePane: () => {
        closed = true;
        return Promise.resolve(ok(undefined));
      },
    };
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(result.message).toContain("held");
    expect(closed).toBe(false);
    expect(lines).toContain("pane pane-1 left open for drilldown");
  }, 30_000);

  slowIntegration(
    "narrates once when the runtime reports it waited for the pane's shell",
    {
      budgetMs: 30_000,
      reason: "integrates a pane launch and observes the runtime waiting narration",
    },
    async () => {
      const cwd = fixture();
      await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], {
        cwd,
      });

      const runtime: Runtime = {
        ...stubRuntime(),
        startAgent: (pane, _kind, _args, onWaitingForPane) => {
          onWaitingForPane?.();
          return Promise.resolve(ok({ id: "agent-1", pane }));
        },
      };
      const lines: string[] = [];

      const result = await runInterlockRun(["demo", "a"], {
        cwd,
        clock: createControlledClock(),
        runtime,
        narrate: (line) => lines.push(line),
      });

      expect(result.exitCode).toBe(0);
      expect(lines.filter((line) => line === "waiting for the pane's shell")).toHaveLength(1);
    },
  );

  it("bases the worktree on the repository's HEAD at run time, not the approval receipt's commit", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });
    const approvalSha = headSha(cwd);

    writeFileSync(join(cwd, "merged-after-approval.txt"), "a later merge\n");
    commitAll(cwd, "merge landed after approval");
    const headAtRunTime = headSha(cwd);
    expect(headAtRunTime).not.toBe(approvalSha);

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime: stubRuntime(),
    });

    expect(result.exitCode).toBe(0);
    // The worktree's own HEAD sits one commit ahead of headAtRunTime: the runner's own brief
    // commit. The graph base it was cut from is still headAtRunTime, asserted below via the
    // session-started event, which is the claim this test is actually about.
    const commitsBeyondRunTime = fixtureGit(["rev-list", "--count", `${headAtRunTime}..HEAD`], {
      cwd: join(cwd, ".worktrees", "a"),
    }).trim();
    expect(commitsBeyondRunTime).toBe("1");
    expect(existsSync(join(cwd, ".worktrees", "a", "merged-after-approval.txt"))).toBe(true);

    const journal = readFileSync(join(cwd, ".interlock", "ledger", "journal.jsonl"), "utf-8");
    const started = journal
      .trim()
      .split("\n")
      .map((line): unknown => JSON.parse(line))
      .filter(isLedgerEvent)
      .find((event) => event.kind === "session-started");
    if (started === undefined || started.kind !== "session-started") {
      throw new Error("expected a session-started event in the journal");
    }
    expect(started.graphBaseSha).toBe(headAtRunTime);
    expect(started.graphBaseSha).not.toBe(approvalSha);
  }, 30_000);

  it("sends the opening prompt exactly once, after reportIdentity and before waitUntil, naming the brief path", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    const calls: string[] = [];
    let promptText: string | undefined;
    const runtime: Runtime = {
      ...stubRuntime(),
      reportIdentity: (...args) => {
        calls.push("reportIdentity");
        return stubRuntime().reportIdentity(...args);
      },
      prompt: (agent, text) => {
        calls.push("prompt");
        promptText = text;
        return stubRuntime().prompt(agent, text);
      },
      waitUntil: (agent, until, timeoutMs) => {
        calls.push(`waitUntil:${until.join(",")}`);
        return stubRuntime().waitUntil(agent, until, timeoutMs);
      },
    };

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
    });

    expect(result.exitCode).toBe(0);
    expect(calls.filter((call) => call === "prompt")).toHaveLength(1);
    expect(calls.indexOf("prompt")).toBeGreaterThan(calls.indexOf("reportIdentity"));
    expect(calls.indexOf("prompt")).toBeLessThan(calls.indexOf("waitUntil:working,blocked,done"));
    expect(promptText).toContain(".interlock/sessions/demo/a/brief.md");
  }, 30_000);

  it("supplies the graph's role to the ledger brief, the worktree brief and the opening prompt", async () => {
    const cwd = fixture({
      graphYaml: graphYaml.replace("  - id: a\n", "  - id: a\n    role: scout\n"),
    });
    await approve(cwd);

    let promptText: string | undefined;
    const lines: string[] = [];
    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime: {
        ...stubRuntime(),
        prompt: (agent, text) => {
          promptText = text;
          return stubRuntime().prompt(agent, text);
        },
      },
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(sessionStartedFrom(cwd).brief.role).toBe("scout");
    expect(sessionStartedFrom(cwd).walk).toEqual({
      kind: "none",
      because: "the substrate address is none, so there is nothing to ask",
    });
    expect(promptText).toContain(`${defaultRoleTable.scout.prompt} `);
    expect(lines).toContain(
      'role: the repository copy declared "worker"; the graph supplies "scout"; overwritten.',
    );
    const worktreeBrief = readFileSync(
      join(cwd, ".worktrees", "a", ".interlock", "sessions", "demo", "a", "brief.md"),
      "utf-8",
    );
    expect(worktreeBrief).toContain("\nrole: scout\n");
    expect(worktreeBrief).toContain("This walk is empty: the substrate address is none");
  }, 30_000);

  it("refuses to run a roled node with a sentence when the repository's roles.yaml is malformed", async () => {
    const cwd = fixture({
      graphYaml: graphYaml.replace("  - id: a\n", "  - id: a\n    role: scout\n"),
    });
    await approve(cwd);
    writeFileSync(
      join(cwd, ".interlock", "roles.yaml"),
      "interlock: roles@v0\nroles:\n  scuot: {}\n",
    );
    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime: stubRuntime(),
      narrate: () => undefined,
    });
    expect(result).toEqual({
      exitCode: 1,
      message: `${join(cwd, ".interlock", "roles.yaml")}: role "scuot" is not one of scout, planner, implementer, tester, reviewer, verifier; the nearest is "scout"`,
    });
  }, 30_000);

  slowIntegration(
    "sends a concise prompt projection after committing a complete 3000-path canonical brief",
    {
      budgetMs: 20_000,
      reason:
        "integrates a 3000-path Git commit, canonical brief projection and real session drive",
    },
    async () => {
      server = await startFakeSubstrateServer();
      server.responseFor("context", { items: [], vocabulary: "reference@v1" });
      const cwd = fixture({
        withBrief: false,
        localYaml: localYamlFor(server.url, false),
      });
      const authoredBrief = join(cwd, ".interlock", "sessions", "demo", "a", "brief.md");
      mkdirSync(dirname(authoredBrief), { recursive: true });
      writeFileSync(
        authoredBrief,
        demoBriefV1
          .replace(
            "substrate:\n  address: none",
            [
              "context_scope:",
              "  - body/retained.txt",
              "  - inventory/0000.txt",
              "  - inventory/2999.txt",
              "substrate:",
              `  address: ${server.url}`,
            ].join("\n"),
          )
          .replace("# brief", "# brief\n\nRetain body/retained.txt in the opening view."),
      );
      mkdirSync(join(cwd, "body"), { recursive: true });
      writeFileSync(join(cwd, "body", "retained.txt"), "body path\n");
      mkdirSync(join(cwd, "inventory"), { recursive: true });
      const inventoryPaths = Array.from(
        { length: 3000 },
        (_, index) => `inventory/${index.toString().padStart(4, "0")}.txt`,
      );
      for (const path of inventoryPaths) writeFileSync(join(cwd, path), "inventory path\n");
      commitAll(cwd, "add opening-view inventory");
      await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], {
        cwd,
      });

      const worktree = join(cwd, ".worktrees", "a");
      let canonicalCommittedBeforePrompt = false;
      let promptText: string | undefined;
      const runtime: Runtime = {
        ...stubRuntime(),
        prompt: (agent, text) => {
          try {
            fixtureGit(["diff", "--quiet", "HEAD", "--", ".interlock/sessions/demo/a/brief.md"], {
              cwd: worktree,
            });
            canonicalCommittedBeforePrompt = true;
          } catch {
            canonicalCommittedBeforePrompt = false;
          }
          promptText = text;
          return stubRuntime().prompt(agent, text);
        },
      };

      const result = await runInterlockRun(["demo", "a"], {
        cwd,
        clock: createControlledClock(),
        runtime,
      });

      expect(result.exitCode).toBe(0);
      expect(canonicalCommittedBeforePrompt).toBe(true);
      if (promptText === undefined) throw new Error("expected an opening prompt");
      const prompt = promptText;
      const canonical = await readBriefFile(
        join(worktree, ".interlock", "sessions", "demo", "a", "brief.md"),
      );
      if (!isOk(canonical) || canonical.value.kind !== "v1") throw new Error("expected brief@v1");
      const expectedScope = [
        ".interlock/config.yaml",
        ".interlock/graphs/demo.yaml",
        ".interlock/local.yaml",
        ".interlock/sessions/demo/a/brief.md",
        "body/retained.txt",
        ...inventoryPaths,
      ];
      expect(canonical.value.frontMatter.scope).toEqual(expectedScope);
      expect(canonical.value.frontMatter.contextScope).toEqual([
        "body/retained.txt",
        "inventory/0000.txt",
        "inventory/2999.txt",
      ]);
      expect(server.calls).toHaveLength(1);
      expect(server.calls[0]?.body).toEqual({
        node: { graph: "demo", id: "a" },
        scope: ["body/retained.txt", "inventory/0000.txt", "inventory/2999.txt"],
        role: "worker",
      });

      const journal = readFileSync(join(cwd, ".interlock", "ledger", "journal.jsonl"), "utf-8");
      const started = journal
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line))
        .filter(isLedgerEvent)
        .find((event) => event.kind === "session-started");
      if (started === undefined || started.kind !== "session-started") {
        throw new Error("expected a session-started event in the journal");
      }
      expect(started.brief.scope).toEqual(canonical.value.frontMatter.scope);
      expect(prompt).toContain("Prompt projection, not a brief file.");
      expect(prompt).toContain("It deliberately omits scope entries");
      expect(prompt).toContain("must not replace the canonical file");
      expect(prompt).not.toContain("Read it first and treat it as binding.");
      expect(prompt).toContain("interlock: brief@v1");
      expect(prompt).toContain("graph: demo");
      expect(prompt).toContain("node: a");
      expect(prompt).toContain("role: worker");
      expect(prompt).toContain("id: standing");
      expect(prompt).toContain('run: "true"');
      expect(prompt).toContain(`address: ${server.url}`);
      expect(prompt).toMatch(/graph_base_sha: [0-9a-f]{40}/);
      expect(prompt).toMatch(/session: [0-9a-f-]{36}/);
      expect(prompt).toContain("scope_count: 3005");
      expect(prompt).toContain(
        `scope_sha256: ${createHash("sha256")
          .update(JSON.stringify(canonical.value.frontMatter.scope), "utf8")
          .digest("hex")}`,
      );
      expect(prompt).toContain("scope_serialization: UTF-8 JSON.stringify(scope)");
      expect(prompt).toContain("context_scope:");
      expect(prompt).toContain("  - body/retained.txt");
      expect(prompt).toContain("  - inventory/0000.txt");
      expect(prompt).toContain("  - inventory/2999.txt");
      expect(prompt).toContain("canonical_path: .interlock/sessions/demo/a/brief.md");
      expect(prompt).toContain("Retain body/retained.txt in the opening view.");
      for (const path of inventoryPaths) {
        if (path === "inventory/0000.txt" || path === "inventory/2999.txt") continue;
        expect(prompt).not.toContain(path);
      }
    },
  );

  it("writes the brief into the worktree even though it is not yet committed in the repository", async () => {
    directory = mkdtempSync(join(runsRoot, "run-"));
    process.env["INTERLOCK_RUNTIMES"] = join(directory, "does-not-exist.yaml");
    const cwd = directory;
    mkdirSync(join(cwd, ".interlock", "graphs"), { recursive: true });
    writeFileSync(join(cwd, ".interlock", "graphs", "demo.yaml"), graphYaml);
    writeFileSync(join(cwd, ".interlock", "config.yaml"), configYaml);
    writeFileSync(join(cwd, ".interlock", "local.yaml"), localYaml);
    gitInitFixture(cwd);
    commitAll(cwd, "graph content");

    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    mkdirSync(join(cwd, ".interlock", "sessions", "demo", "a"), {
      recursive: true,
    });
    writeFileSync(join(cwd, ".interlock", "sessions", "demo", "a", "brief.md"), demoBriefV1);

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime: stubRuntime(),
    });

    expect(result.exitCode).toBe(0);
    expect(result.message).toContain("cleared");
    const briefInWorktree = join(
      cwd,
      ".worktrees",
      "a",
      ".interlock",
      "sessions",
      "demo",
      "a",
      "brief.md",
    );
    expect(existsSync(briefInWorktree)).toBe(true);
    const read = await readBriefFile(briefInWorktree);
    if (!isOk(read) || read.value.kind !== "v1") {
      throw new Error("expected the worktree copy to read as brief@v1");
    }
    expect(read.value.frontMatter.runner.kind).toBe("worktree");
    expect(read.value.body).toContain("# brief");
  }, 30_000);

  it("removes a landed sibling's worktree before it creates its own, leaving the run's result as it was", async () => {
    const cwd = fixture({ ignoreWorktrees: true });
    await approve(cwd);
    const sibling = addNodeWorktree(cwd, "demo", "landed");
    const head = commitFile(sibling.path, "landed.txt", "landed\n");
    await recordNode(cwd, sibling, head, "cleared", "lapsed");
    landByAncestry(cwd, sibling);

    const lines: string[] = [];
    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime: stubRuntime(),
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(lines).toContain("worktree demo/landed removed: cleared and on main");
    expect(existsSync(sibling.path)).toBe(false);
    expect(existsSync(join(cwd, ".worktrees", "a"))).toBe(true);
  }, 30_000);

  it("narrates a refusal to remove a landed sibling's worktree without changing the run's result", async () => {
    const cwd = fixture({ ignoreWorktrees: true });
    await approve(cwd);
    const sibling = addNodeWorktree(cwd, "demo", "landed");
    const head = commitFile(sibling.path, "landed.txt", "landed\n");
    await recordNode(cwd, sibling, head, "cleared", "lapsed");
    landByAncestry(cwd, sibling);
    writeFileSync(join(sibling.path, "scratch.txt"), "still working\n");

    const lines: string[] = [];
    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime: stubRuntime(),
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(lines.some((line) => line.startsWith("worktree demo/landed kept: "))).toBe(true);
    expect(existsSync(join(sibling.path, "scratch.txt"))).toBe(true);
  }, 30_000);

  it("narrates each step to stdout as it happens, ending on the agent's screen at judgement", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    const lines: string[] = [];
    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock({ initialTime: 0 }),
      runtime: {
        ...stubRuntime(),
        waitUntil: finishedWaitUntil(join(cwd, ".worktrees", "a")),
      },
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    const sessionMatch = result.message.match(/session ([^,]+),/);
    if (sessionMatch === null) {
      throw new Error("expected a session id in the result message");
    }
    const [, sessionId] = sessionMatch;

    const { rest, briefCommitLine } = extractBriefCommitLine(lines);
    expect(briefCommitLine).toMatch(/^brief committed [0-9a-f]+$/);
    expect(rest).toEqual([
      `main sampled: main at ${headSha(cwd)}`,
      `leased a (session ${sessionId}, expires 1970-01-01T00:01:00.000Z)`,
      "no machine provider (provider: none)",
      `worktree at ${join(cwd, ".worktrees", "a")} on ${headSha(cwd)}`,
      "brief written",
      "context none: no substrate addressed",
      "pane pane-1 opened",
      "runtime default (claude, model undeclared)",
      "agent agent-1 started (claude)",
      "agent argv []",
      "identity reported",
      "agent ready (idle)",
      "prompt sent",
      "waiting for idle, blocked or done (timeout 5000ms)",
      "agent screen: (no output)",
    ]);
  }, 30_000);

  it("narrates 'agent working' once the agent moves off idle, before the long wait", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    const runtime: Runtime = {
      ...stubRuntime(),
      waitUntil: (agent, until, timeoutMs) =>
        until.includes("working")
          ? Promise.resolve(ok("working"))
          : finishedWaitUntil(join(cwd, ".worktrees", "a"))(agent, until, timeoutMs),
    };
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock({ initialTime: 0 }),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    const sessionMatch = result.message.match(/session ([^,]+),/);
    if (sessionMatch === null) {
      throw new Error("expected a session id in the result message");
    }
    const [, sessionId] = sessionMatch;

    const { rest, briefCommitLine } = extractBriefCommitLine(lines);
    expect(briefCommitLine).toMatch(/^brief committed [0-9a-f]+$/);
    expect(rest).toEqual([
      `main sampled: main at ${headSha(cwd)}`,
      `leased a (session ${sessionId}, expires 1970-01-01T00:01:00.000Z)`,
      "no machine provider (provider: none)",
      `worktree at ${join(cwd, ".worktrees", "a")} on ${headSha(cwd)}`,
      "brief written",
      "context none: no substrate addressed",
      "pane pane-1 opened",
      "runtime default (claude, model undeclared)",
      "agent agent-1 started (claude)",
      "agent argv []",
      "identity reported",
      "agent ready (idle)",
      "prompt sent",
      "agent working",
      "waiting for idle, blocked or done (timeout 5000ms)",
      "agent screen: (no output)",
    ]);
  }, 30_000);

  it("retries through every attempt, then keeps the pane open and judges as interrupted when the opening prompt is never taken", async () => {
    const cwd = fixture({ graphYaml: graphYamlWithExpectOutput });
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    let closed = false;
    const runtime: Runtime = {
      ...stubRuntime(),
      waitUntil: (agent, until, timeoutMs) =>
        until.includes("working")
          ? Promise.resolve(err({ kind: "timeout", until, timeoutMs, status: "idle" }))
          : stubRuntime().waitUntil(agent, until, timeoutMs),
      closePane: () => {
        closed = true;
        return Promise.resolve(ok(undefined));
      },
    };
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(result.message).toContain("held");
    expect(closed).toBe(false);
    expect(lines).toContain("prompt not taken after 20000ms; retrying (1 of 2): submit keystroke");
    expect(lines).toContain("prompt not taken after 20000ms; retrying (2 of 2): opening prompt");
    expect(lines).toContain(
      "opening prompt not taken after 3 attempts; pane pane-1 stays open; a person may deliver it by hand",
    );
    expect(lines).toContain("pane pane-1 left open for drilldown");
  }, 30_000);

  it("does not close the pane when a keystroke attempt's submit call errors but the agent then goes working", async () => {
    const cwd = fixture({ graphYaml: graphYamlWithExpectOutput });
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    let closed = false;
    let deliveryWaitCalls = 0;
    const runtime: Runtime = {
      ...stubRuntime(),
      waitUntil: (agent, until, timeoutMs) => {
        if (until.includes("working")) {
          deliveryWaitCalls += 1;
          return deliveryWaitCalls === 1
            ? Promise.resolve(err({ kind: "timeout", until, timeoutMs, status: "idle" }))
            : Promise.resolve(ok("working"));
        }
        return finishedWaitUntil(join(cwd, ".worktrees", "a"))(agent, until, timeoutMs);
      },
      sendPaneKeys: () =>
        Promise.resolve(err({ kind: "remote", code: "agent_pane_busy", message: "busy" })),
      closePane: () => {
        closed = true;
        return Promise.resolve(ok(undefined));
      },
    };
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(result.message).toContain("held");
    expect(closed).toBe(false);
    expect(lines).toContain("prompt not taken after 20000ms; retrying (1 of 2): submit keystroke");
    expect(lines).toContain("submit keystroke returned agent_pane_busy; waiting for working");
    expect(lines).toContain("agent working");
    expect(lines).toContain("pane pane-1 left open for drilldown");
  }, 30_000);

  it("proceeds as a normal run when the agent resumes inside the grace window after every delivery attempt fails", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    let closed = false;
    const runtime: Runtime = {
      ...stubRuntime(),
      waitUntil: (agent, until, timeoutMs) => {
        if (until.length === 1 && until[0] === "working") {
          return Promise.resolve(ok("working"));
        }
        if (until.includes("working")) {
          return Promise.resolve(err({ kind: "timeout", until, timeoutMs, status: "idle" }));
        }
        return finishedWaitUntil(join(cwd, ".worktrees", "a"))(agent, until, timeoutMs);
      },
      closePane: () => {
        closed = true;
        return Promise.resolve(ok(undefined));
      },
    };
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(result.message).toContain("cleared");
    expect(closed).toBe(true);
    expect(lines).toContain(
      "opening prompt not taken after 3 attempts; pane pane-1 stays open; a person may deliver it by hand",
    );
    expect(lines).toContain("agent working");
    expect(lines).toContain("waiting for idle, blocked or done (timeout 5000ms)");
  }, 30_000);

  it("narrates a runtime refusal at the moment it happens and does not leave the lease dangling silently", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    const runtime: Runtime = {
      ...stubRuntime(),
      startAgent: () => Promise.resolve(err({ kind: "transport", because: "agent CLI crashed" })),
    };

    const lines: string[] = [];
    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock({ initialTime: 0 }),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(1);
    expect(result.message).toBe("agent start refused: agent CLI crashed");
    const { rest, briefCommitLine } = extractBriefCommitLine(lines);
    expect(briefCommitLine).toMatch(/^brief committed [0-9a-f]+$/);
    expect(rest).toHaveLength(10);
    expect(rest[0]).toBe(`main sampled: main at ${headSha(cwd)}`);
    expect(rest[1]).toMatch(/^leased a \(session .+, expires 1970-01-01T00:01:00\.000Z\)$/);
    expect(rest.slice(2)).toEqual([
      "no machine provider (provider: none)",
      `worktree at ${join(cwd, ".worktrees", "a")} on ${headSha(cwd)}`,
      "brief written",
      "context none: no substrate addressed",
      "pane pane-1 opened",
      "runtime default (claude, model undeclared)",
      "agent start refused: agent CLI crashed",
      "lease not renewed; the sweeper will collect it at 1970-01-01T00:01:00.000Z",
    ]);
  }, 30_000);

  it("answers a startup dialog with the configured keys before sending the prompt", async () => {
    const cwd = fixture({ localYaml: localYamlWithStartupAnswers });
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    let blocked = true;
    const sentKeys: (readonly string[])[] = [];
    const lines: string[] = [];
    const runtime: Runtime = {
      ...stubRuntime(),
      waitUntil: (agent, until, timeoutMs) =>
        until.length === 2
          ? Promise.resolve(ok(blocked ? "blocked" : "idle"))
          : stubRuntime().waitUntil(agent, until, timeoutMs),
      read: () => Promise.resolve(ok(blocked ? "trust this project? [Down/Enter]" : "")),
      sendKeys: (_agent, keys) => {
        sentKeys.push(keys);
        blocked = false;
        return Promise.resolve(ok(undefined));
      },
    };

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(sentKeys).toEqual([["Down", "Enter"]]);
    const sentIndex = lines.indexOf("startup answer sent (trust this project)");
    expect(sentIndex).toBeGreaterThan(-1);
    expect(sentIndex).toBeLessThan(lines.indexOf("prompt sent"));
  }, 30_000);

  it("refuses when the agent stays blocked at startup with no configured answer, closing the pane before any prompt is taken", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    let closed = false;
    const runtime: Runtime = {
      ...stubRuntime(),
      waitUntil: (agent, until, timeoutMs) =>
        until.length === 2
          ? Promise.resolve(ok("blocked"))
          : stubRuntime().waitUntil(agent, until, timeoutMs),
      read: () => Promise.resolve(ok("Is this a project you created or one you trust?")),
      closePane: () => {
        closed = true;
        return Promise.resolve(ok(undefined));
      },
    };

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
    });

    expect(result.exitCode).toBe(1);
    expect(result.message).toBe(
      "agent blocked at startup with no configured answer; screen: Is this a project you created or one you trust?",
    );
    expect(closed).toBe(true);
  }, 30_000);

  it("waits through unknown, then blocked, then idle before sending the prompt", async () => {
    const cwd = fixture({ localYaml: localYamlWithStartupAnswers });
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    const statuses: ("unknown" | "blocked" | "idle")[] = ["unknown", "blocked", "idle"];
    const lines: string[] = [];
    const runtime: Runtime = {
      ...stubRuntime(),
      waitUntil: (agent, until, timeoutMs) =>
        until.length === 2
          ? Promise.resolve(ok(statuses.shift() ?? "idle"))
          : stubRuntime().waitUntil(agent, until, timeoutMs),
      read: () => Promise.resolve(ok("trust this project? [Down/Enter]")),
    };

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(statuses).toHaveLength(0);
    const answered = lines.indexOf("startup answer sent (trust this project)");
    const ready = lines.indexOf("agent ready (idle)");
    const prompted = lines.indexOf("prompt sent");
    expect(answered).toBeGreaterThan(-1);
    expect(ready).toBeGreaterThan(answered);
    expect(prompted).toBeGreaterThan(ready);
  }, 30_000);

  it("refuses with the last observed status when the agent never becomes ready", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    const runtime: Runtime = {
      ...stubRuntime(),
      waitUntil: (agent, until, timeoutMs) =>
        until.length === 2
          ? Promise.resolve(err({ kind: "timeout", until, timeoutMs, status: "working" }))
          : stubRuntime().waitUntil(agent, until, timeoutMs),
    };

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
    });

    expect(result.exitCode).toBe(1);
    expect(result.message).toBe(
      "startup refused: agent not ready after 60000ms; last status working",
    );
  }, 30_000);

  slowIntegration(
    "runs worktree_setup commands in the worktree before the pane opens, narrating each",
    {
      budgetMs: 10_000,
      reason: "integrates worktree setup, approval and pane ordering",
    },
    async () => {
      const cwd = fixture({
        localYaml: localYamlWithWorktreeSetup("true", "true"),
      });
      await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], {
        cwd,
      });

      const lines: string[] = [];
      const result = await runInterlockRun(["demo", "a"], {
        cwd,
        clock: createControlledClock({ initialTime: 0 }),
        runtime: stubRuntime(),
        narrate: (line) => lines.push(line),
      });

      expect(result.exitCode).toBe(0);
      expect(lines.indexOf("worktree setup: true")).toBeGreaterThan(lines.indexOf("brief written"));
      expect(lines.filter((line) => line === "worktree setup: true")).toHaveLength(2);
      expect(lines.indexOf("pane pane-1 opened")).toBeGreaterThan(
        lines.lastIndexOf("worktree setup: true"),
      );
    },
  );

  it("refuses on a failing worktree_setup command, naming it and its exit code, without opening a pane", async () => {
    const cwd = fixture({
      localYaml: localYamlWithWorktreeSetup("false"),
    });
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    const lines: string[] = [];
    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock({ initialTime: 0 }),
      runtime: stubRuntime(),
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(1);
    const [refusal, storeLine, separator, logLine] = result.message
      .slice("worktree setup refused: ".length)
      .split("\n");
    expect(refusal).toBe('"false" exited 1.');
    expect(storeLine?.startsWith("worktree setup store: ")).toBe(true);
    expect(storeLine?.endsWith(" (runner's default)")).toBe(true);
    expect(separator).toBe("");
    expect(logLine?.startsWith("setup output kept at ")).toBe(true);
    expect(lines).toContain("worktree setup: false");
    expect(lines).not.toContain("pane pane-1 opened");
    expect(lines.at(-1)).toBe(
      "lease not renewed; the sweeper will collect it at 1970-01-01T00:01:00.000Z",
    );
  }, 30_000);

  it("writes the agent's screen into the worktree and narrates its last non-empty line before judgement", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    const runtime: Runtime = {
      ...stubRuntime(),
      read: () => Promise.resolve(ok("> ran the gates\n> summarised the diff\n\n")),
    };
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(result.message).toContain("cleared");
    expect(lines).toContain("agent screen: > summarised the diff");
    const screenPath = join(
      cwd,
      ".worktrees",
      "a",
      ".interlock",
      "sessions",
      "demo",
      "a",
      "screen.txt",
    );
    expect(existsSync(screenPath)).toBe(true);
    expect(readFileSync(screenPath, "utf-8")).toBe("> ran the gates\n> summarised the diff\n\n");
  }, 30_000);

  it("narrates a failed screen read and still reaches judgement", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    const runtime: Runtime = {
      ...stubRuntime(),
      read: () => Promise.resolve(err({ kind: "transport", because: "the pane vanished" })),
    };
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(result.message).toContain("cleared");
    expect(lines).toContain("agent screen read refused: the pane vanished");
    const screenPath = join(
      cwd,
      ".worktrees",
      "a",
      ".interlock",
      "sessions",
      "demo",
      "a",
      "screen.txt",
    );
    expect(existsSync(screenPath)).toBe(false);
  }, 30_000);

  it("waits through a mid-run blocked agent, narrating the pane and the screen, before it settles", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    let call = 0;
    const runtime: Runtime = {
      ...stubRuntime(),
      waitUntil: (agent, until, timeoutMs) => {
        call += 1;
        if (call === 1) return Promise.resolve(ok("idle")); // startup
        if (call === 2) return Promise.resolve(ok("working")); // prompt taken
        if (call === 3) return Promise.resolve(ok("blocked")); // the long wait, first pass
        if (call === 4) return Promise.resolve(ok("working")); // back to work
        if (call === 5) return Promise.resolve(ok("idle")); // settles
        if (call === 6)
          return Promise.resolve(err({ kind: "timeout", until, timeoutMs, status: "idle" })); // the answer-grace window closes with no further resume
        return stubRuntime().waitUntil(agent, until, timeoutMs);
      },
      read: () => Promise.resolve(ok("waiting on your approval to run a command\n")),
    };
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(result.message).toContain("cleared");
    expect(lines).toContain(
      "agent blocked; answer in pane pane-1: waiting on your approval to run a command",
    );
    expect(lines.filter((line) => line === "agent working")).toHaveLength(2);
    const blockedIndex = lines.indexOf(
      "agent blocked; answer in pane pane-1: waiting on your approval to run a command",
    );
    expect(blockedIndex).toBeGreaterThan(-1);
    expect(lines.lastIndexOf("agent working")).toBeGreaterThan(blockedIndex);
  }, 30_000);

  slowIntegration(
    "holds on uncommitted work without running any gate when the agent leaves the worktree dirty",
    {
      budgetMs: 10_000,
      reason: "integrates dirty-worktree custody and gate suppression",
    },
    async () => {
      const cwd = fixture();
      await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], {
        cwd,
      });

      let closed = false;
      const runtime: Runtime = {
        ...stubRuntime(),
        waitUntil: (agent, until, timeoutMs) => {
          if (until[0] === "idle") {
            writeFileSync(
              join(cwd, ".worktrees", "a", "uncommitted.txt"),
              "staged, never committed\n",
            );
          }
          return stubRuntime().waitUntil(agent, until, timeoutMs);
        },
        closePane: () => {
          closed = true;
          return Promise.resolve(ok(undefined));
        },
      };
      const lines: string[] = [];

      const result = await runInterlockRun(["demo", "a"], {
        cwd,
        clock: createControlledClock(),
        runtime,
        narrate: (line) => lines.push(line),
      });

      expect(result.exitCode).toBe(0);
      expect(result.message).toContain("held");
      expect(lines).toContain("1 uncommitted path(s) in the worktree; gates judge commits only");
      expect(lines).toContain("  uncommitted.txt");
      expect(lines).toContain("pane pane-1 left open for drilldown");
      expect(closed).toBe(false);
      expect(lines.indexOf("agent screen: (no output)")).toBeLessThan(
        lines.indexOf("1 uncommitted path(s) in the worktree; gates judge commits only"),
      );

      const journal = readFileSync(join(cwd, ".interlock", "ledger", "journal.jsonl"), "utf-8");
      const events = journal
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line))
        .filter(isLedgerEvent);
      const held = events.find(
        (event) => event.kind === "outcome-set" && event.outcome.kind === "held",
      );
      if (held === undefined || held.kind !== "outcome-set") {
        throw new Error("expected a held outcome-set event in the journal");
      }
      expect(held.outcome.kind === "held" ? held.outcome.on : undefined).toEqual({
        kind: "uncommitted-work",
        paths: 1,
      });
    },
  );

  it("still narrates the agent screen when gate judging itself refuses", async () => {
    const cwd = fixture({ graphYaml: graphYamlWithBadPlaceholder });
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    const runtime: Runtime = {
      ...stubRuntime(),
      read: () => Promise.resolve(ok("> summarised the diff")),
    };
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(1);
    expect(result.message).toContain("gates refused");
    expect(lines).toContain("agent screen: > summarised the diff");
    expect(
      existsSync(join(cwd, ".worktrees", "a", ".interlock", "sessions", "demo", "a", "screen.txt")),
    ).toBe(true);
  }, 30_000);

  it("narrates only the first five of a larger uncommitted-paths list", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    const dirtyFiles = Array.from({ length: 6 }, (_, i) => `dirty-${i}.txt`);
    const runtime: Runtime = {
      ...stubRuntime(),
      waitUntil: (agent, until, timeoutMs) => {
        if (until[0] === "idle") {
          for (const name of dirtyFiles) {
            writeFileSync(join(cwd, ".worktrees", "a", name), "staged, never committed\n");
          }
        }
        return stubRuntime().waitUntil(agent, until, timeoutMs);
      },
    };
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(result.message).toContain("held");
    expect(lines).toContain("6 uncommitted path(s) in the worktree; gates judge commits only");
    const narratedPaths = lines.filter((line) => line.startsWith("  dirty-"));
    expect(narratedPaths).toHaveLength(5);
    expect(narratedPaths).not.toContain(`  ${dirtyFiles[5]}`);
  }, 30_000);

  it("names the node as the agent's preferred herdr name", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });

    let preferredId: string | undefined;
    const runtime: Runtime = {
      ...stubRuntime(),
      startAgent: (pane, _kind, _args, _onWaitingForPane, preferred) => {
        preferredId = preferred;
        return Promise.resolve(ok({ id: "agent-1", pane }));
      },
    };

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
    });

    expect(result.exitCode).toBe(0);
    expect(preferredId).toBe("a");
  }, 30_000);

  it("narrates prior work and threads it into the opening prompt when resuming a worktree that carries it", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });
    const baseSha = headSha(cwd);
    const worktreePath = join(cwd, ".worktrees", "a");

    // Stand up the worktree by hand, as an earlier interrupted session would have left it: one
    // real commit beyond the graph base, plus a path never committed.
    fixtureGit(["worktree", "add", "-b", "graph/demo/a", worktreePath, baseSha], { cwd });
    writeFileSync(
      join(worktreePath, "earlier-session.txt"),
      "partial progress from a session that never finished\n",
    );
    commitAll(worktreePath, "partial progress");
    writeFileSync(join(worktreePath, "still-uncommitted.txt"), "left over, never committed\n");

    let promptText: string | undefined;
    const runtime: Runtime = {
      ...stubRuntime(),
      prompt: (_agent, text) => {
        promptText = text;
        return Promise.resolve(ok(undefined));
      },
    };
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime,
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(0);
    expect(lines).toContain(
      "worktree carries prior work: 1 uncommitted path(s), 1 commit(s) beyond the graph base",
    );
    expect(promptText).toContain(
      "This worktree carries work from an earlier session of this node: " +
        "1 uncommitted path(s) and 1 commit(s) beyond the graph base.",
    );
  }, 30_000);

  it("refuses a resumed branch whose code base is stale", async () => {
    const cwd = fixture();
    await runGraphApprove(["demo", "--by", "Rodrigo Sasaki", "--because", "looks right"], { cwd });
    const branchBaseSha = headSha(cwd);
    const worktreePath = join(cwd, ".worktrees", "a");

    fixtureGit(["worktree", "add", "-b", "graph/demo/a", worktreePath, branchBaseSha], {
      cwd,
    });
    writeFileSync(
      join(worktreePath, "earlier-session.txt"),
      "partial progress from a session that never finished\n",
    );
    commitAll(worktreePath, "partial progress");

    writeFileSync(join(cwd, "merged-after-approval.txt"), "main moved on\n");
    commitAll(cwd, "main moved on by one commit");
    const mainHeadSha = headSha(cwd);
    expect(mainHeadSha).not.toBe(branchBaseSha);

    const lines: string[] = [];
    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime: stubRuntime(),
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(1);
    expect(result.message).toContain("stale base");
    expect(result.message).toContain("changes outside .interlock/: yes");
    const journal = readFileSync(join(cwd, ".interlock", "ledger", "journal.jsonl"), "utf-8");
    const started = journal
      .trim()
      .split("\n")
      .map((line): unknown => JSON.parse(line))
      .filter(isLedgerEvent)
      .find((event) => event.kind === "session-started");
    expect(started).toBeUndefined();
  }, 30_000);

  it("materializes the acceptance, records the brief and gates the node from the same approved declaration on a reused worktree with an older base", async () => {
    const cwd = fixture({ ignoreWorktrees: true });
    await approve(cwd);
    const branchBaseSha = headSha(cwd);
    const worktreePath = join(cwd, ".worktrees", "a");
    fixtureGit(["worktree", "add", "-b", "graph/demo/a", worktreePath, branchBaseSha], {
      cwd,
    });
    writeFileSync(join(worktreePath, "earlier-session.txt"), "partial progress\n");
    commitAll(worktreePath, "partial progress");

    const newerAcceptance = "the larger, newer spec\n\nwith a second paragraph";
    writeFileSync(
      join(cwd, ".interlock", "graphs", "demo.yaml"),
      graphYaml
        .replace(
          "    acceptance: a trivial node",
          "    acceptance: |\n      the larger, newer spec\n\n      with a second paragraph",
        )
        .replace("      - id: own-gate", "      - id: newer-gate"),
    );
    commitAll(cwd, "rewrite the node's acceptance and gate after its brief was authored");
    await approve(cwd);
    const mainHeadSha = headSha(cwd);
    expect(mainHeadSha).not.toBe(branchBaseSha);

    const lines: string[] = [];
    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock(),
      runtime: { ...stubRuntime(), waitUntil: finishedWaitUntil(worktreePath) },
      narrate: (line) => lines.push(line),
    });
    expect(result.exitCode, result.message).toBe(0);
    expect(lines).toContain(
      "acceptance: the repository copy's acceptance for node a differs from the graph's; overwritten.",
    );

    expect(
      readFileSync(join(worktreePath, ".interlock", "graphs", "demo.yaml"), "utf-8"),
    ).toContain("acceptance: a trivial node");
    expect(
      readFileSync(join(cwd, ".interlock", "sessions", "demo", "a", "brief.md"), "utf-8"),
    ).toBe(demoBriefV1);

    const started = sessionStartedFrom(cwd);
    expect(started.graphBaseSha).toBe(branchBaseSha);
    expect(started.brief.acceptance).toBe(`${newerAcceptance}\n`);
    expect(started.brief.gates).toEqual(["standing", "newer-gate"]);

    const materialized = await readBriefFile(
      join(worktreePath, ".interlock", "sessions", "demo", "a", "brief.md"),
    );
    if (!isOk(materialized) || materialized.value.kind !== "v1") {
      throw new Error("expected the materialized brief@v1");
    }
    expect(materialized.value.frontMatter.runner).toMatchObject({ graphBaseSha: branchBaseSha });
    expect(materialized.value.frontMatter.gates.map((gate) => gate.id)).toEqual(
      started.brief.gates,
    );
    expect(materialized.value.body).toContain(
      [
        "## Acceptance (verbatim from the graph)",
        "",
        "> the larger, newer spec",
        ">",
        "> with a second paragraph",
        "",
      ].join("\n"),
    );
    expect(materialized.value.body).not.toContain("a trivial node");

    const judged = ledgerGatesOf(cwd);
    expect(judged).toEqual(["standing", "newer-gate"]);
  }, 30_000);
});

function setCatalogue(cwd: string, contents: string): void {
  const path = join(cwd, "runtimes.yaml");
  writeFileSync(path, contents);
  process.env["INTERLOCK_RUNTIMES"] = path;
}

function sessionStartedFrom(cwd: string): Extract<LedgerEvent, { kind: "session-started" }> {
  const journal = readFileSync(join(cwd, ".interlock", "ledger", "journal.jsonl"), "utf-8");
  const started = journal
    .trim()
    .split("\n")
    .map((line): unknown => JSON.parse(line))
    .filter(isLedgerEvent)
    .find((event) => event.kind === "session-started");
  if (started === undefined || started.kind !== "session-started") {
    throw new Error("expected a session-started event in the journal");
  }
  return started;
}

function ledgerGatesOf(cwd: string): readonly string[] {
  const journal = readFileSync(join(cwd, ".interlock", "ledger", "journal.jsonl"), "utf-8");
  const moved = journal
    .trim()
    .split("\n")
    .map((line): unknown => JSON.parse(line))
    .filter(isLedgerEvent)
    .flatMap((event) =>
      event.kind === "gate-moved" && event.node.graph === "demo" && event.node.id === "a"
        ? [event.gate]
        : [],
    );
  return [...new Set(moved)];
}

describe("interlock run: --runtime selection", () => {
  it("the --runtime flag beats local.yaml's legacy runtime: block, recorded on the session and narrated", async () => {
    const cwd = fixture();
    setCatalogue(
      cwd,
      [
        "interlock: runtimes@v0",
        "runtimes:",
        "  luna:",
        "    kind: codex",
        "    model: luna-model",
        "",
      ].join("\n"),
    );
    await approve(cwd);
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a", "--runtime", "luna"], {
      cwd,
      clock: createControlledClock({ initialTime: 0 }),
      runtime: {
        ...stubRuntime(),
        waitUntil: finishedWaitUntil(join(cwd, ".worktrees", "a")),
      },
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode, result.message).toBe(0);
    expect(lines).toContain("runtime luna (codex, luna-model)");
    const started = sessionStartedFrom(cwd);
    expect(started.session.runtime).toEqual({
      name: "luna",
      kind: "codex",
      model: "luna-model",
      provider: "unknown",
      chosenBy: { kind: "explicit" },
    });
  }, 30_000);

  it("refuses an unknown --runtime name with a sentence listing the known runtimes, before any lease is taken", async () => {
    const cwd = fixture();
    setCatalogue(
      cwd,
      [
        "interlock: runtimes@v0",
        "runtimes:",
        "  luna:",
        "    kind: codex",
        "    model: luna-model",
        "",
      ].join("\n"),
    );
    await approve(cwd);
    const journalBefore = readFileSync(join(cwd, ".interlock", "ledger", "journal.jsonl"), "utf-8");

    const result = await runInterlockRun(["demo", "a", "--runtime", "nope"], {
      cwd,
    });

    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('"nope"');
    expect(result.message).toContain("luna");
    expect(result.message).toContain("default");
    const journalAfter = readFileSync(join(cwd, ".interlock", "ledger", "journal.jsonl"), "utf-8");
    expect(journalAfter).toBe(journalBefore);
  });

  it("with no flag, local.yaml's default_runtime wins over the legacy runtime: block", async () => {
    const cwd = fixture({
      localYaml: `${localYaml}default_runtime: luna\n`,
    });
    setCatalogue(
      cwd,
      [
        "interlock: runtimes@v0",
        "runtimes:",
        "  luna:",
        "    kind: codex",
        "    model: luna-model",
        "",
      ].join("\n"),
    );
    await approve(cwd);
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock({ initialTime: 0 }),
      runtime: {
        ...stubRuntime(),
        waitUntil: finishedWaitUntil(join(cwd, ".worktrees", "a")),
      },
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode, result.message).toBe(0);
    expect(lines).toContain("runtime luna (codex, luna-model)");
    const started = sessionStartedFrom(cwd);
    expect(started.session.runtime).toEqual({
      name: "luna",
      kind: "codex",
      model: "luna-model",
      provider: "unknown",
      chosenBy: {
        kind: "fallback",
        because: 'no routable profile; used default_runtime "luna"',
      },
    });
  }, 30_000);

  it("with no flag and no default_runtime, falls back to the legacy runtime: block named default", async () => {
    const cwd = fixture();
    await approve(cwd);
    const lines: string[] = [];

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock({ initialTime: 0 }),
      runtime: {
        ...stubRuntime(),
        waitUntil: finishedWaitUntil(join(cwd, ".worktrees", "a")),
      },
      narrate: (line) => lines.push(line),
    });

    expect(result.exitCode, result.message).toBe(0);
    expect(lines).toContain("runtime default (claude, model undeclared)");
    const started = sessionStartedFrom(cwd);
    expect(started.session.runtime).toEqual({
      name: "default",
      kind: "claude",
      model: undefined,
      provider: "unknown",
      chosenBy: {
        kind: "fallback",
        because: "no routable profile; used the legacy default resolution",
      },
    });
  }, 30_000);
});

describe("interlock run: a node whose outcome is already decided", () => {
  const demoA = { graph: "demo", id: "a" };

  async function openLedger(cwd: string, initialTime: number) {
    return unwrap(
      await createLedger({
        clock: createControlledClock({ initialTime }),
        directory: await sharedJournalDirectory(cwd),
      }),
    );
  }

  async function recordOutcome(cwd: string, recorded: Outcome): Promise<void> {
    const ledger = await openLedger(cwd, 0);
    ledger.append({ kind: "outcome-set", node: demoA, outcome: recorded });
    await ledger.close();
  }

  async function leaseTakenThenAbandoned(cwd: string): Promise<void> {
    const ledger = await openLedger(cwd, 0);
    ledger.append({
      kind: "session-started",
      session: { id: "session-0", node: demoA, runtime: sessionRuntime.unknown() },
      brief: {
        graph: "demo",
        node: "a",
        role: "worker",
        acceptance: "",
        gates: [],
        scope: [],
      },
    });
    ledger.append({ kind: "lease-taken", node: demoA, session: "session-0", expiry: 1_000 });
    await ledger.close();
    const swept = await runInterlockSweep([], {
      cwd,
      clock: createControlledClock({ initialTime: 5_000 }),
    });
    expect(swept.message).toBe("sweep: abandoned 1 session(s): session-0.");
  }

  const journalOf = (cwd: string): string =>
    readFileSync(join(cwd, ".interlock", "ledger", "journal.jsonl"), "utf-8");

  const refusals: readonly {
    readonly name: string;
    readonly decided: Outcome;
    readonly message: string;
  }[] = [
    {
      name: "cleared",
      decided: { kind: "cleared", receipts: [] },
      message:
        "a: outcome is cleared, which is terminal; its proof is already held, so there is nothing to run.",
    },
    {
      name: "cancelled by a person",
      decided: outcome.cancelled([], "Rodrigo Sasaki", "acceptance dropped"),
      message:
        "a: outcome is cancelled by Rodrigo Sasaki (acceptance dropped), which is terminal; node reset refuses it, so run this work from a new graph version.",
    },
    {
      name: "superseded",
      decided: outcome.superseded([], "Rodrigo Sasaki", "acceptance re-versioned"),
      message:
        "a: outcome is superseded by Rodrigo Sasaki (acceptance re-versioned), which is terminal; node reset refuses it, so run this work from a new graph version.",
    },
  ];

  it.each(refusals)(
    "refuses a node that is $name in one sentence, before a worktree, a session or a pane exists",
    async ({ decided, message }) => {
      const cwd = fixture();
      await approve(cwd);
      await recordOutcome(cwd, decided);
      const journalBefore = journalOf(cwd);
      let paneOpened = false;

      const result = await runInterlockRun(["demo", "a"], {
        cwd,
        clock: createControlledClock({ initialTime: 0 }),
        runtime: {
          ...stubRuntime(),
          openPane: () => {
            paneOpened = true;
            return Promise.resolve(ok({ id: "pane-1" }));
          },
        },
      });

      expect(result).toEqual({ exitCode: 1, message });
      expect(existsSync(join(cwd, ".worktrees", "a"))).toBe(false);
      expect(paneOpened).toBe(false);
      expect(journalOf(cwd)).toBe(journalBefore);
    },
    30_000,
  );

  it("runs a node whose lease the sweeper abandoned, since that cancellation decided nothing", async () => {
    const cwd = fixture();
    await approve(cwd);
    await leaseTakenThenAbandoned(cwd);

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock({ initialTime: 5_000 }),
      runtime: {
        ...stubRuntime(),
        waitUntil: finishedWaitUntil(join(cwd, ".worktrees", "a")),
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.message).toContain("cleared");
  }, 30_000);

  it("resets a node the sweeper abandoned and then runs it to cleared", async () => {
    const cwd = fixture();
    await approve(cwd);
    await leaseTakenThenAbandoned(cwd);

    const reset = await runNodeReset(
      ["demo", "a", "--by", "Rodrigo Sasaki", "--because", "the agent never started"],
      { cwd, clock: createControlledClock({ initialTime: 5_000 }) },
    );
    expect(reset).toEqual({ exitCode: 0, message: "a: reset by Rodrigo Sasaki." });

    const result = await runInterlockRun(["demo", "a"], {
      cwd,
      clock: createControlledClock({ initialTime: 5_000 }),
      runtime: {
        ...stubRuntime(),
        waitUntil: finishedWaitUntil(join(cwd, ".worktrees", "a")),
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.message).toContain("cleared");
  }, 30_000);
});
