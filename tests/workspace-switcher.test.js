// @ts-check

import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import {
  startWorkspaceSnapshotRefresh,
  writeWorkspaceSnapshot,
} from "../plugins/workspace-switcher/snapshot.js";
import {
  mergeCurrentWorkspaces,
  readWorkspaceHistory,
} from "../plugins/workspace-switcher/store.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setWorkspaceState } from "../plugins/workspace-switcher/workspace-state.js";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const pluginDirectory = join(repositoryRoot, "plugins", "workspace-switcher");
const mockHerdrPath = join(repositoryRoot, "tests", "fixtures", "mock-herdr.js");
const mockTerminalPath = join(repositoryRoot, "tests", "fixtures", "mock-terminal.js");

/** @type {string} */
let testDirectory;
/** @type {string} */
let stateDirectory;
/** @type {string} */
let herdrLogPath;
/** @type {string} */
let herdrStatePath;
/** @type {string} */
let herdrConfigPath;
/** @type {NodeJS.ProcessEnv} */
let pluginEnvironment;

beforeEach(() => {
  testDirectory = mkdtempSync(join(tmpdir(), "workspace-switcher-"));
  stateDirectory = join(testDirectory, "plugin-state");
  herdrLogPath = join(testDirectory, "herdr-calls.log");
  herdrStatePath = join(testDirectory, "herdr-state.json");
  herdrConfigPath = join(testDirectory, "config.toml");
  mkdirSync(stateDirectory);
  writeFileSync(herdrLogPath, "");
  writeFileSync(join(testDirectory, "counter"), "100\n");
  writeHerdrSnapshot({ workspaces: [], panes: [] });
  pluginEnvironment = {
    ...process.env,
    COLORTERM: "truecolor",
    HERDR_BIN_PATH: mockHerdrPath,
    HERDR_CONFIG_PATH: herdrConfigPath,
    HERDR_MOCK_COUNTER: join(testDirectory, "counter"),
    HERDR_MOCK_LOG: herdrLogPath,
    HERDR_MOCK_PANES: herdrStatePath,
    HERDR_PLUGIN_CONTEXT_JSON: "{}",
    HERDR_PLUGIN_STATE_DIR: stateDirectory,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${mockTerminalPath}`]
      .filter(Boolean)
      .join(" "),
    TERM: "xterm-256color",
  };
  writeFileSync(herdrConfigPath, '[theme]\nname = "one-light"\n');
});

afterEach(() => {
  stopSnapshotRefresh();
  rmSync(testDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
});

describe("workspace-switcher plugin", () => {
  it("exits a live picker when another agent creates and focuses a workspace", async () => {
    const current = join(testDirectory, "current");
    const initial = {
      focused_workspace_id: "w1",
      focused_tab_id: "w1:t1",
      workspaces: [{ workspace_id: "w1", focused: true, active_tab_id: "w1:t1" }],
      panes: [{ workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", cwd: current }],
    };
    writeHerdrSnapshot(initial);
    const picker = spawn(process.execPath, [join(pluginDirectory, "picker.js")], {
      cwd: pluginDirectory,
      env: pluginEnvironment,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let errors = "";
    picker.stdout.on("data", (data) => {
      output += data;
    });
    picker.stderr.on("data", (data) => {
      errors += data;
    });
    const exited = new Promise((resolve) => picker.once("exit", resolve));
    try {
      await expect.poll(() => output, { timeout: 3000 }).toContain("esc close");
      writeHerdrSnapshot({
        ...initial,
        focused_workspace_id: "w2",
        focused_tab_id: "w2:t1",
        workspaces: [
          { ...initial.workspaces[0], focused: false },
          { workspace_id: "w2", focused: true, active_tab_id: "w2:t1" },
        ],
        panes: [
          ...initial.panes,
          {
            workspace_id: "w2",
            tab_id: "w2:t1",
            pane_id: "w2:p1",
            cwd: join(testDirectory, "created"),
          },
        ],
      });

      await expect.poll(() => picker.exitCode, { timeout: 2500 }).toBe(0);
      expect(errors).toBe("");
      expect(herdrCalls().some((args) => ["close", "focus", "create"].includes(args[1]))).toBe(
        false,
      );
      expect(processIsRunning(refreshOwnerPid())).toBe(false);
    } finally {
      if (picker.exitCode === null) picker.kill("SIGTERM");
      await exited;
    }
  });

  it("removes a temporary snapshot when an atomic replacement fails", () => {
    mkdirSync(join(stateDirectory, "herdr-snapshot.jsonl"));

    expect(() =>
      writeWorkspaceSnapshot(
        [
          {
            workspaceId: "w1",
            name: "workspace",
            panes: [
              {
                paneId: "w1:p1",
                cwd: testDirectory,
                branch: null,
                focused: true,
                lastFocused: 1,
              },
            ],
          },
        ],
        stateDirectory,
      ),
    ).toThrow();

    expect(readdirSync(stateDirectory)).toEqual(["herdr-snapshot.jsonl"]);
  });

  it("uses recorded history without inventing cached focus times when the picker reads Herdr", async () => {
    const current = createGitDirectory("current", "main");
    const other = createGitDirectory("other", "develop");
    writeHistory([{ dir: current, branch: "main", lastFocused: Date.now() }]);
    writeHerdrSnapshot({
      focused_pane_id: "w1:p1",
      workspaces: [
        { workspace_id: "w1", focused: true, number: 1 },
        { workspace_id: "w2", focused: false, number: 2 },
      ],
      panes: [
        { workspace_id: "w1", pane_id: "w1:p1", cwd: current, focused: true },
        { workspace_id: "w2", pane_id: "w2:p1", cwd: other, focused: true },
      ],
    });

    await runPicker("\x1b");
    waitForSnapshot((workspaces) => workspaces.length === 2);

    expect(snapshotEntries().map((workspace) => workspace.panes[0].lastFocused)).toEqual([
      null,
      null,
    ]);
    const history = mergeCurrentWorkspaces(snapshotEntries(), readWorkspaceHistory(stateDirectory));
    expect(history.today.map((entry) => entry.dir)).toEqual([current]);
    expect(history.earlier.map((entry) => entry.dir)).toEqual([other]);
  });

  it("records only the event workspace pane's focus time in the atomic snapshot", () => {
    const first = createGitDirectory("first", "main");
    const second = createGitDirectory("second", "develop");
    writeHerdrSnapshot({
      focused_pane_id: "w2:p1",
      workspaces: [
        { workspace_id: "w1", focused: false, number: 1 },
        { workspace_id: "w2", focused: true, number: 2 },
      ],
      panes: [
        { workspace_id: "w1", pane_id: "w1:p1", cwd: first, focused: true },
        { workspace_id: "w2", pane_id: "w2:p1", cwd: second, focused: true },
      ],
    });

    const before = Date.now();
    emitPluginEvent("workspace.focused", { workspace_id: "w2", workspace_cwd: second });
    const after = Date.now();

    expect(snapshotEntries()[0].panes[0].lastFocused).toBeNull();
    expect(snapshotEntries()[1].panes[0].lastFocused).toBeGreaterThanOrEqual(before);
    expect(snapshotEntries()[1].panes[0].lastFocused).toBeLessThanOrEqual(after);
    expect(readdirSync(stateDirectory).some((file) => file.includes(".tmp"))).toBe(false);
    const history = mergeCurrentWorkspaces(snapshotEntries(), readWorkspaceHistory(stateDirectory));
    expect(history.today.map((entry) => entry.dir)).toEqual([second]);
    expect(history.earlier.map((entry) => entry.dir)).toEqual([first]);
  });

  it("keeps cached pane focus times when the event selects another pane", () => {
    const first = createGitDirectory("first", "main");
    const second = createGitDirectory("second", "develop");
    const earlier = Date.now() - 24 * 60 * 60 * 1000;
    writeSnapshotCache([
      {
        workspaceId: "w1",
        name: "first",
        panes: [
          { paneId: "w1:p1", cwd: first, branch: "main", focused: true, lastFocused: earlier },
          { paneId: "w1:p2", cwd: second, branch: "develop", focused: false, lastFocused: null },
        ],
      },
    ]);
    writeHerdrSnapshot({
      workspaces: [{ workspace_id: "w1", label: "first", focused: true, active_tab_id: "w1:t1" }],
      layouts: [{ workspace_id: "w1", tab_id: "w1:t1", focused_pane_id: "w1:p2" }],
      panes: [
        { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", cwd: first },
        { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p2", cwd: second },
      ],
    });

    emitPluginEvent("workspace.focused", { workspace_id: "w1", workspace_cwd: first });

    expect(snapshotEntries()[0].panes[0].lastFocused).toBe(earlier);
    expect(snapshotEntries()[0].panes[1].lastFocused).toBeGreaterThan(earlier);
  });

  it("records the selected existing workspace's focused pane when switching from the picker", async () => {
    const first = createGitDirectory("first", "main");
    const second = createGitDirectory("second", "develop");
    const third = createGitDirectory("third", "feature");
    const earlier = Date.now() - 24 * 60 * 60 * 1000;
    writeSnapshotCache([
      {
        workspaceId: "w1",
        name: "first",
        panes: [
          { paneId: "w1:p1", cwd: first, branch: "main", focused: true, lastFocused: earlier },
        ],
      },
      {
        workspaceId: "w2",
        name: "second",
        panes: [
          { paneId: "w2:p1", cwd: second, branch: "develop", focused: false, lastFocused: null },
          { paneId: "w2:p2", cwd: third, branch: "feature", focused: true, lastFocused: null },
        ],
      },
    ]);
    writeHerdrSnapshot({
      focused_pane_id: "w1:p1",
      workspaces: [
        { workspace_id: "w1", label: "first", focused: true, active_tab_id: "w1:t1" },
        { workspace_id: "w2", label: "second", focused: false, active_tab_id: "w2:t1" },
      ],
      layouts: [
        { workspace_id: "w1", tab_id: "w1:t1", focused_pane_id: "w1:p1" },
        { workspace_id: "w2", tab_id: "w2:t1", focused_pane_id: "w2:p2" },
      ],
      panes: [
        { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", cwd: first },
        { workspace_id: "w2", tab_id: "w2:t1", pane_id: "w2:p1", cwd: second },
        { workspace_id: "w2", tab_id: "w2:t1", pane_id: "w2:p2", cwd: third },
      ],
    });

    const before = Date.now();
    await runPicker("\r");
    const after = Date.now();

    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["workspace", "focus", "w2"],
    ]);
    const workspaces = snapshotEntries();
    expect(workspaces[0].panes[0].lastFocused).toBe(earlier);
    expect(workspaces[1].panes[0].lastFocused).toBeNull();
    expect(workspaces[1].panes[1].lastFocused).toBeGreaterThanOrEqual(before);
    expect(workspaces[1].panes[1].lastFocused).toBeLessThanOrEqual(after);
  });

  it("does not let a delayed branch refresh erase a newer picker focus time", () => {
    const workspace = createGitDirectory("workspace", "main");
    const now = Date.now();
    writeSnapshotCache([
      {
        workspaceId: "w1",
        name: "workspace",
        panes: [{ paneId: "w1:p1", cwd: workspace, branch: null, focused: true, lastFocused: now }],
      },
    ]);

    startWorkspaceSnapshotRefresh(
      [
        {
          workspaceId: "w1",
          name: "workspace",
          panes: [
            { paneId: "w1:p1", cwd: workspace, branch: null, focused: true, lastFocused: null },
          ],
        },
      ],
      stateDirectory,
      "w1",
    );
    waitForCondition(
      () =>
        snapshotEntries()[0]?.panes[0]?.branch === "main" &&
        !existsSync(join(stateDirectory, "snapshot-refresh.json")),
    );

    expect(snapshotEntries()[0].panes[0].lastFocused).toBe(now);
  });

  it.each(["cached pane", "directory history"])(
    "puts a workspace in Today using its most recent activity from an unselected pane's %s",
    (source) => {
      const now = new Date("2026-10-15T12:05:00+01:00").getTime();
      const lastFocused = 1792061942710;
      const selectedDir = join(testDirectory, "tree", "checkout-web");
      const otherDir = join(testDirectory, "tree", "shopify");
      const branch = "use-graphql-metafield-owner-type";
      const workspaces = [
        {
          workspaceId: "w3B",
          name: "shopify",
          panes: [
            {
              paneId: "w3B:p9",
              cwd: selectedDir,
              branch,
              focused: true,
              lastFocused: 1791366857535,
            },
            {
              paneId: "w3B:p2",
              cwd: otherDir,
              branch: "other-branch",
              focused: false,
              lastFocused: source === "cached pane" ? lastFocused : null,
            },
          ],
        },
      ];
      writeHistory([
        { dir: selectedDir, branch: "old-branch", lastFocused: 1791367748614 },
        {
          dir: otherDir,
          branch: "other-branch",
          lastFocused: source === "directory history" ? lastFocused : 1792055854067,
        },
      ]);
      const before = JSON.stringify(workspaces);

      const history = mergeCurrentWorkspaces(
        workspaces,
        readWorkspaceHistory(stateDirectory, now),
        now,
      );

      expect(history.today).toMatchObject([
        { workspaceId: "w3B", workspaceName: "shopify", dir: selectedDir, branch, lastFocused },
      ]);
      expect(history.earlier).toEqual([]);
      expect(JSON.stringify(workspaces)).toBe(before);
    },
  );

  it("does not attribute shared directory history to an unselected pane in another workspace", () => {
    const now = Date.now();
    const yesterday = new Date(now).setHours(0, 0, 0, 0) - 1;
    const dir = join(testDirectory, "shared");
    const selectedDir = join(testDirectory, "selected");
    const workspaces = [
      {
        workspaceId: "w1",
        name: "first",
        panes: [{ paneId: "w1:p1", cwd: dir, branch: null, focused: true, lastFocused: now }],
      },
      {
        workspaceId: "w2",
        name: "second",
        panes: [
          {
            paneId: "w2:p1",
            cwd: selectedDir,
            branch: null,
            focused: true,
            lastFocused: yesterday,
          },
          { paneId: "w2:p2", cwd: dir, branch: null, focused: false, lastFocused: null },
        ],
      },
    ];
    writeHistory([{ dir, branch: null, lastFocused: now }]);

    const history = mergeCurrentWorkspaces(
      workspaces,
      readWorkspaceHistory(stateDirectory, now),
      now,
    );

    expect(history.today.map((entry) => entry.workspaceId)).toEqual(["w1"]);
    expect(history.earlier).toMatchObject([{ workspaceId: "w2", lastFocused: yesterday }]);
  });

  it("merges an old directory into the open workspace for the same Git worktree", () => {
    const root = createGitDirectory("src", "topic");
    const oldDir = join(root, "areas/world-support/zone-templates");
    mkdirSync(oldDir, { recursive: true });
    const otherRoot = createGitDirectory("different-worktree", "topic");
    const now = Date.now();
    writeHistory([
      { dir: oldDir, branch: "topic", lastFocused: now },
      { dir: otherRoot, branch: "topic", lastFocused: now - 1 },
    ]);
    const workspaces = [
      {
        workspaceId: "w4M",
        name: "zone-templates",
        panes: [{ paneId: "w4M:p1", cwd: root, branch: "topic", focused: true, lastFocused: null }],
      },
    ];

    const history = mergeCurrentWorkspaces(
      workspaces,
      readWorkspaceHistory(stateDirectory, now),
      now,
    );

    expect(history.today).toMatchObject([
      { workspaceId: "w4M", dir: root, lastFocused: now, workspaceDirectories: [root, oldDir] },
      { dir: otherRoot },
    ]);
    expect(history.earlier).toEqual([]);
  });

  it("does not merge separate open workspaces in the same Git repository", () => {
    const root = createGitDirectory("repo", "topic");
    const nested = join(root, "nested");
    mkdirSync(nested);
    const historic = join(root, "historic");
    mkdirSync(historic);
    const now = Date.now();
    writeHistory([
      { dir: nested, branch: "topic", lastFocused: now },
      { dir: historic, branch: "topic", lastFocused: now - 1 },
    ]);
    const workspaces = [root, nested].map((cwd, index) => ({
      workspaceId: `w${index}`,
      name: "repo",
      panes: [{ paneId: `w${index}:p1`, cwd, branch: "topic", focused: true, lastFocused: now }],
    }));

    const history = mergeCurrentWorkspaces(
      workspaces,
      readWorkspaceHistory(stateDirectory, now),
      now,
    );

    expect(history.today.map((entry) => entry.workspaceId)).toEqual(["w0", "w1", undefined]);
    expect(history.today[2].dir).toBe(historic);
  });

  it("ranks recorded recent work near the top of Earlier when cached pane timestamps are null", () => {
    const now = new Date("2026-10-15T09:36:26+01:00").getTime();
    const lastFocused = 1791561684095;
    const dir = join(testDirectory, "review-dev-dash-checkout-ui-extension-log", "checkout-web");
    const olderDir = join(testDirectory, "older", "checkout-web");
    const unknownDir = join(testDirectory, "unknown");
    const branch = "haozhi/dev-dash-checkout-ui-extension-log";
    const workspaces = [
      {
        workspaceId: "w37",
        name: "checkout-web",
        panes: [
          {
            paneId: "w37:p1",
            cwd: olderDir,
            branch: "older",
            focused: true,
            lastFocused: 1791553813457,
          },
        ],
      },
      {
        workspaceId: "w3D",
        name: "checkout-web",
        panes: [
          { paneId: "w3D:p1", cwd: dir, branch, focused: true, lastFocused: null },
          { paneId: "w3D:p2", cwd: dir, branch: null, focused: false, lastFocused: null },
        ],
      },
      {
        workspaceId: "wUnknown",
        name: "unknown",
        panes: [
          {
            paneId: "wUnknown:p1",
            cwd: unknownDir,
            branch: null,
            focused: true,
            lastFocused: null,
          },
        ],
      },
    ];
    writeHistory([{ dir, branch, lastFocused }]);

    const history = mergeCurrentWorkspaces(
      workspaces,
      readWorkspaceHistory(stateDirectory, now),
      now,
    );

    expect(history.today).toEqual([]);
    expect(history.earlier.map((entry) => entry.workspaceId)).toEqual(["w3D", "w37", "wUnknown"]);
    expect(history.earlier[0]).toMatchObject({ branch, lastFocused });
    expect(history.earlier[2].lastFocused).toBeNull();
    expect(workspaces[1].panes.map((pane) => pane.lastFocused)).toEqual([null, null]);
  });

  it("keeps null focus times when directory history belongs to multiple workspaces", () => {
    const now = Date.now();
    const dir = join(testDirectory, "shared");
    const workspaces = ["w1", "w2"].map((workspaceId) => ({
      workspaceId,
      name: "shared",
      panes: [
        { paneId: `${workspaceId}:p1`, cwd: dir, branch: null, focused: true, lastFocused: null },
      ],
    }));
    writeHistory([{ dir, branch: null, lastFocused: now }]);

    const history = mergeCurrentWorkspaces(
      workspaces,
      readWorkspaceHistory(stateDirectory, now),
      now,
    );

    expect(history.today).toEqual([]);
    expect(history.earlier.map((entry) => entry.lastFocused)).toEqual([null, null]);
  });

  it("uses newer recorded history when a unique workspace's cached focus time is stale", () => {
    const now = Date.now();
    const yesterday = new Date(now).setHours(0, 0, 0, 0) - 1;
    const dir = join(testDirectory, "Self reflection, peer review, mastery");
    const workspaces = [
      {
        workspaceId: "w3A",
        name: "Self reflection, peer review, mastery",
        panes: [
          { paneId: "w3A:p1", cwd: dir, branch: "main", focused: true, lastFocused: yesterday },
          { paneId: "w3A:p2", cwd: dir, branch: "main", focused: false, lastFocused: yesterday },
        ],
      },
    ];
    writeHistory([{ dir, branch: "main", lastFocused: now }]);

    const history = mergeCurrentWorkspaces(
      workspaces,
      readWorkspaceHistory(stateDirectory, now),
      now,
    );

    expect(history.today).toMatchObject([{ workspaceId: "w3A", lastFocused: now }]);
    expect(history.earlier).toEqual([]);
    expect(workspaces[0].panes[0].lastFocused).toBe(yesterday);
  });

  it("does not apply ambiguous directory history to duplicate workspaces", () => {
    const now = Date.now();
    const yesterday = new Date(now).setHours(0, 0, 0, 0) - 1;
    const dir = join(testDirectory, "shared");
    const workspaces = ["w1", "w2"].map((workspaceId) => ({
      workspaceId,
      name: "shared",
      panes: [
        {
          paneId: `${workspaceId}:p1`,
          cwd: dir,
          branch: null,
          focused: true,
          lastFocused: yesterday,
        },
      ],
    }));
    writeHistory([{ dir, branch: null, lastFocused: now }]);

    const history = mergeCurrentWorkspaces(
      workspaces,
      readWorkspaceHistory(stateDirectory, now),
      now,
    );

    expect(history.today).toEqual([]);
    expect(history.earlier.map((entry) => entry.lastFocused)).toEqual([yesterday, yesterday]);
  });

  it("keeps a newer cached focus time instead of older directory history", () => {
    const now = Date.now();
    const yesterday = new Date(now).setHours(0, 0, 0, 0) - 1;
    const dir = join(testDirectory, "workspace");
    const workspaces = [
      {
        workspaceId: "w1",
        name: "workspace",
        panes: [{ paneId: "w1:p1", cwd: dir, branch: null, focused: true, lastFocused: now }],
      },
    ];
    writeHistory([{ dir, branch: null, lastFocused: yesterday }]);

    const history = mergeCurrentWorkspaces(
      workspaces,
      readWorkspaceHistory(stateDirectory, now),
      now,
    );

    expect(history.today[0].lastFocused).toBe(now);
  });

  it("records branch history, deduplicates directories, and orders by recent focus", async () => {
    const checkout = createGitDirectory("checkout-web", "feature/payment");
    const dotfiles = createGitDirectory("dotfiles", "main");
    writeHerdrSnapshot({
      workspaces: [
        { workspace_id: "w1", focused: true, number: 1 },
        { workspace_id: "w2", focused: false, number: 2 },
      ],
      panes: [
        { workspace_id: "w1", cwd: checkout, focused: true },
        { workspace_id: "w2", cwd: dotfiles, focused: true },
      ],
    });

    runPlugin("record-workspace.js", { workspace_cwd: checkout });
    runPlugin("record-workspace.js", { workspace_cwd: dotfiles });
    runPlugin("record-workspace.js", { workspace_cwd: checkout });
    clearHerdrCalls();
    await runPicker("\r");

    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["workspace", "focus", "w2"],
    ]);
    expect(historyEntries().filter((entry) => entry.dir === checkout)).toHaveLength(3);
    expect(historyEntries().at(-1)).toMatchObject({
      dir: checkout,
      branch: "feature/payment",
    });
  });

  it("seeds current workspaces only on the first plugin event", () => {
    const current = createGitDirectory("current", "main");
    const other = createGitDirectory("other", "develop");
    const later = createGitDirectory("later", "release");
    writeHerdrSnapshot({
      workspaces: [
        { workspace_id: "w1", focused: false, number: 1 },
        { workspace_id: "w2", focused: true, number: 2 },
      ],
      panes: [
        { workspace_id: "w1", cwd: other, focused: true },
        { workspace_id: "w2", cwd: current, focused: true },
      ],
    });
    runPlugin("record-workspace.js", { workspace_cwd: current });

    writeHerdrSnapshot({
      workspaces: [{ workspace_id: "w3", focused: true, number: 1 }],
      panes: [{ workspace_id: "w3", cwd: later, focused: true }],
    });
    runPlugin("record-workspace.js", { workspace_cwd: current });

    expect(historyEntries().map((entry) => entry.dir)).toEqual([current, other, current, current]);
    expect(historyEntries().some((entry) => entry.dir === later)).toBe(false);
  });

  it("records a manually created workspace before it receives further use", async () => {
    const existing = createGitDirectory("existing", "main");
    const created = createGitDirectory("created", "feature/new-workspace");
    writeHistory([{ dir: existing, branch: "main", lastFocused: Date.now() - 1 }]);
    writeHerdrSnapshot({
      workspaces: [
        { workspace_id: "w1", focused: false, number: 1 },
        { workspace_id: "w2", focused: true, number: 2 },
      ],
      panes: [
        { workspace_id: "w1", cwd: existing, focused: true },
        { workspace_id: "w2", cwd: created, focused: true },
      ],
    });

    emitPluginEvent("workspace.created", {
      workspace_id: "w2",
      workspace_cwd: created,
    });
    clearHerdrCalls();
    await runPicker("/created\r");

    expect(historyEntries().at(-1)).toMatchObject({
      dir: created,
      branch: "feature/new-workspace",
    });
    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["workspace", "focus", "w2"],
    ]);
  });

  it("caches every current pane and refreshes only the focused pane's Git branch", async () => {
    const dotfiles = createGitDirectory("dotfiles", "main");
    const docs = createGitDirectory("docs", "docs-branch");
    const stale = createGitDirectory("stale", "stale-branch");
    const earlier = Date.now() - 24 * 60 * 60 * 1000;
    writeSnapshotCache([
      {
        workspaceId: "w1",
        name: "dotfiles",
        panes: [
          { cwd: dotfiles, branch: "cached-main", focused: true, lastFocused: earlier },
          { cwd: docs, branch: "cached-docs", focused: false, lastFocused: earlier - 1 },
        ],
      },
      {
        workspaceId: "old-w9",
        name: "closed",
        panes: [{ cwd: stale, branch: "stale-branch", focused: true, lastFocused: earlier }],
      },
    ]);
    writeHerdrSnapshot({
      focused_pane_id: "w1:p1",
      workspaces: [
        {
          workspace_id: "w1",
          label: "dotfiles",
          active_tab_id: "w1:t1",
          focused: true,
          number: 1,
        },
      ],
      tabs: [{ workspace_id: "w1", tab_id: "w1:t1", number: 1 }],
      layouts: [{ workspace_id: "w1", tab_id: "w1:t1", focused_pane_id: "w1:p1" }],
      panes: [
        { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", cwd: dotfiles },
        { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p2", cwd: docs },
      ],
    });

    const result = await runPicker("\x1b");
    const text = stripTerminalControls(result.stdout);

    expect(text).toContain("dotfiles [cached-main]");
    expect(text).not.toContain("dotfiles: dotfiles");
    expect(text).not.toContain("stale");
    waitForCondition(
      () =>
        !existsSync(join(stateDirectory, "snapshot-refresh.json")) &&
        snapshotEntries()[0]?.panes[0]?.branch === "main",
    );
    expect(snapshotEntries()).toEqual([
      {
        workspaceId: "w1",
        name: "dotfiles",
        panes: [
          expect.objectContaining({
            cwd: dotfiles,
            branch: "main",
            focused: true,
            lastFocused: earlier,
          }),
          {
            paneId: "w1:p2",
            cwd: docs,
            branch: "cached-docs",
            focused: false,
            lastFocused: earlier - 1,
          },
        ],
      },
    ]);
  });

  it("preserves a cached branch when Git fails", async () => {
    const workspace = join(testDirectory, "workspace");
    const bin = join(testDirectory, "bin");
    const attempted = join(testDirectory, "git-attempted");
    mkdirSync(workspace);
    mkdirSync(bin);
    const fakeGit = join(bin, "git");
    writeFileSync(fakeGit, `#!/bin/sh\ntouch "$HERDR_GIT_ATTEMPTED"\nexit 1\n`);
    chmodSync(fakeGit, 0o755);
    pluginEnvironment.PATH = `${bin}:${process.env.PATH ?? ""}`;
    pluginEnvironment.HERDR_GIT_ATTEMPTED = attempted;
    writeSnapshotCache([
      {
        workspaceId: "w1",
        name: "workspace",
        panes: [
          {
            cwd: workspace,
            branch: "cached-branch",
            focused: true,
            lastFocused: Date.now(),
          },
        ],
      },
    ]);
    writeHerdrSnapshot({
      focused_pane_id: "w1:p1",
      workspaces: [
        {
          workspace_id: "w1",
          label: "workspace",
          active_tab_id: "w1:t1",
          focused: true,
          number: 1,
        },
      ],
      tabs: [],
      layouts: [{ workspace_id: "w1", tab_id: "w1:t1", focused_pane_id: "w1:p1" }],
      panes: [{ workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", cwd: workspace }],
    });

    await runPicker("\x1b");
    waitForFile(attempted);
    waitForCondition(() => !existsSync(join(stateDirectory, "snapshot-refresh.json")));

    expect(snapshotEntries()[0]?.panes[0]?.branch).toBe("cached-branch");
  });

  it("does not wait for branch refresh and cancels the previous refresh process", async () => {
    const workspace = join(testDirectory, "slow-workspace");
    const control = join(testDirectory, "git-control");
    const bin = join(testDirectory, "bin");
    mkdirSync(workspace);
    mkdirSync(control);
    mkdirSync(bin);
    const fakeGit = join(bin, "git");
    writeFileSync(
      fakeGit,
      `#!/bin/sh
printf '%s\\n' "$$" >> "$HERDR_TEST_CONTROL/starts"
trap 'printf "%s\\n" "$$" >> "$HERDR_TEST_CONTROL/terms"; exit 0' TERM INT
while [ ! -f "$HERDR_TEST_CONTROL/release-$$" ]; do sleep 0.01; done
printf 'slow-branch\\n'
`,
    );
    chmodSync(fakeGit, 0o755);
    pluginEnvironment.PATH = `${bin}:${process.env.PATH ?? ""}`;
    pluginEnvironment.HERDR_TEST_CONTROL = control;
    writeHerdrSnapshot({
      focused_pane_id: "w1:p1",
      workspaces: [
        {
          workspace_id: "w1",
          label: "slow-workspace",
          active_tab_id: "w1:t1",
          focused: true,
          number: 1,
        },
      ],
      tabs: [],
      layouts: [{ workspace_id: "w1", tab_id: "w1:t1", focused_pane_id: "w1:p1" }],
      panes: [{ workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", cwd: workspace }],
    });

    await runPicker("\x1b");
    waitForFile(join(control, "starts"));
    const firstGitPid = readFileSync(join(control, "starts"), "utf8").trim();
    const firstRefreshPid = refreshOwnerPid();

    await runPicker("\x1b");
    waitForCondition(() => readLines(join(control, "starts")).length === 2);
    const secondGitPid = readLines(join(control, "starts"))[1];
    waitForCondition(() => refreshOwnerPid() !== firstRefreshPid);
    waitForCondition(() => !processIsRunning(firstRefreshPid));

    expect(secondGitPid).not.toBe(firstGitPid);
    expect(snapshotEntries()[0]).toMatchObject({
      workspaceId: "w1",
      panes: [{ cwd: workspace, branch: null }],
    });

    writeFileSync(join(control, `release-${secondGitPid}`), "");
    waitForSnapshot((snapshot) => snapshot[0]?.panes[0]?.branch === "slow-branch");
  });

  it("shows one current workspace while searching all of its pane directories", async () => {
    const dotfiles = createGitDirectory("dotfiles", "main");
    const worktree = createGitDirectory("kumar303.workspace-switcher", "feature/switcher");
    const now = Date.now();
    writeSnapshotCache([
      {
        workspaceId: "w1",
        name: "dotfiles",
        panes: [
          {
            cwd: worktree,
            branch: "feature/switcher",
            focused: true,
            lastFocused: now,
          },
          { cwd: dotfiles, branch: "main", focused: false, lastFocused: now - 1 },
        ],
      },
    ]);
    writeHistory([{ dir: dotfiles, branch: "main", lastFocused: now - 1 }]);
    writeHerdrSnapshot({
      focused_pane_id: "w1:p1",
      workspaces: [
        {
          workspace_id: "w1",
          label: "dotfiles",
          active_tab_id: "w1:t1",
          focused: true,
          number: 1,
        },
      ],
      tabs: [],
      layouts: [{ workspace_id: "w1", tab_id: "w1:t1", focused_pane_id: "w1:p1" }],
      panes: [
        { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", cwd: worktree },
        { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p2", cwd: dotfiles },
      ],
    });

    const result = await runPicker("/dotfiles\r");
    const text = stripTerminalControls(result.stdout);

    expect(text).toContain("dotfiles: kumar303.workspace-switcher [feature/switcher]");
    expect(text).not.toContain("dotfiles [main]");
    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["workspace", "focus", "w1"],
    ]);
  });

  it("lists duplicate paths as distinct workspaces and focuses the selected workspace id", async () => {
    const shared = createGitDirectory("shared", "main");
    const now = Date.now();
    writeSnapshotCache([
      {
        workspaceId: "w1",
        name: "one",
        panes: [{ cwd: shared, branch: "main", focused: true, lastFocused: now }],
      },
      {
        workspaceId: "w2",
        name: "two",
        panes: [{ cwd: shared, branch: "main", focused: true, lastFocused: now - 1 }],
      },
    ]);
    writeHistory([{ dir: shared, branch: "main", lastFocused: now - 2 }]);
    writeHerdrSnapshot({
      focused_pane_id: "w1:p1",
      workspaces: [
        { workspace_id: "w1", label: "one", active_tab_id: "w1:t1", focused: true, number: 1 },
        {
          workspace_id: "w2",
          label: "two",
          active_tab_id: "w2:t1",
          focused: false,
          number: 2,
        },
      ],
      tabs: [
        { workspace_id: "w1", tab_id: "w1:t1", number: 1 },
        { workspace_id: "w2", tab_id: "w2:t1", number: 1 },
      ],
      layouts: [
        { workspace_id: "w1", tab_id: "w1:t1", focused_pane_id: "w1:p1" },
        { workspace_id: "w2", tab_id: "w2:t1", focused_pane_id: "w2:p1" },
      ],
      panes: [
        { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", cwd: shared },
        { workspace_id: "w2", tab_id: "w2:t1", pane_id: "w2:p1", cwd: shared },
      ],
    });

    const result = await runPicker("\r");
    const text = stripTerminalControls(result.stdout);

    expect(text).toContain("one: shared [main]");
    expect(text).toContain("two: shared [main]");
    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["workspace", "focus", "w2"],
    ]);
  });

  it("prefixes duplicate workspace names with their workspace ids", async () => {
    const first = join(testDirectory, "one", "dotfiles");
    const second = join(testDirectory, "two", "dotfiles");
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    const now = Date.now();
    writeSnapshotCache([
      {
        workspaceId: "w1",
        name: "dotfiles",
        panes: [{ cwd: first, branch: "main", focused: true, lastFocused: now }],
      },
      {
        workspaceId: "w2",
        name: "dotfiles",
        panes: [{ cwd: second, branch: "feature", focused: true, lastFocused: now - 1 }],
      },
    ]);
    writeHerdrSnapshot({
      focused_pane_id: "w1:p1",
      workspaces: [
        {
          workspace_id: "w1",
          label: "dotfiles",
          active_tab_id: "w1:t1",
          focused: true,
          number: 1,
        },
        {
          workspace_id: "w2",
          label: "dotfiles",
          active_tab_id: "w2:t1",
          focused: false,
          number: 2,
        },
      ],
      tabs: [],
      layouts: [
        { workspace_id: "w1", tab_id: "w1:t1", focused_pane_id: "w1:p1" },
        { workspace_id: "w2", tab_id: "w2:t1", focused_pane_id: "w2:p1" },
      ],
      panes: [
        { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", cwd: first },
        { workspace_id: "w2", tab_id: "w2:t1", pane_id: "w2:p1", cwd: second },
      ],
    });

    const result = await runPicker("\r");
    const text = stripTerminalControls(result.stdout);

    expect(text).toContain("w1: dotfiles [main]");
    expect(text).toContain("w2: dotfiles [feature]");
    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["workspace", "focus", "w2"],
    ]);
  });

  it("searches current workspaces by path or cached branch", async () => {
    const dotfiles = createGitDirectory("dotfiles", "main");
    const checkout = createGitDirectory("checkout-web", "feature/payment");
    writeSnapshotCache([
      {
        workspaceId: "w1",
        name: "dotfiles",
        panes: [{ cwd: dotfiles, branch: "main", focused: true, lastFocused: Date.now() }],
      },
      {
        workspaceId: "w2",
        name: "web",
        panes: [
          {
            cwd: checkout,
            branch: "feature/payment",
            focused: true,
            lastFocused: Date.now() - 1,
          },
        ],
      },
    ]);
    writeHerdrSnapshot({
      focused_pane_id: "w1:p1",
      workspaces: [
        {
          workspace_id: "w1",
          label: "dotfiles",
          active_tab_id: "w1:t1",
          focused: true,
          number: 1,
        },
        {
          workspace_id: "w2",
          label: "web",
          active_tab_id: "w2:t1",
          focused: false,
          number: 2,
        },
      ],
      tabs: [],
      layouts: [
        { workspace_id: "w1", tab_id: "w1:t1", focused_pane_id: "w1:p1" },
        { workspace_id: "w2", tab_id: "w2:t1", focused_pane_id: "w2:p1" },
      ],
      panes: [
        { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", cwd: dotfiles },
        { workspace_id: "w2", tab_id: "w2:t1", pane_id: "w2:p1", cwd: checkout },
      ],
    });

    await runPicker("/payment\r");

    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["workspace", "focus", "w2"],
    ]);
  });

  it("searches directory paths and branches before it opens a workspace", async () => {
    const checkout = createGitDirectory("checkout-web", "feature/payment");
    const dotfiles = createGitDirectory("dotfiles", "main");
    writeHistory([
      { dir: dotfiles, branch: "main", lastFocused: Date.now() },
      { dir: checkout, branch: "feature/payment", lastFocused: Date.now() - 1 },
    ]);
    writeHerdrSnapshot({
      workspaces: [
        { workspace_id: "w1", focused: true, number: 1 },
        { workspace_id: "w2", focused: false, number: 2 },
      ],
      panes: [
        { workspace_id: "w1", cwd: dotfiles, focused: true },
        { workspace_id: "w2", cwd: checkout, focused: true },
      ],
    });

    await runPicker("/payment\r");

    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["workspace", "focus", "w2"],
    ]);
  });

  it("starts on the last used workspace without changing history order", async () => {
    const current = join(testDirectory, "current");
    const previous = join(testDirectory, "previous");
    const older = join(testDirectory, "older");
    writeHistory([
      { dir: current, branch: null, lastFocused: Date.now() },
      { dir: previous, branch: null, lastFocused: Date.now() - 1 },
      { dir: older, branch: null, lastFocused: Date.now() - 2 },
    ]);
    writeHerdrSnapshot({
      workspaces: [
        { workspace_id: "w1", focused: true, number: 1 },
        { workspace_id: "w2", focused: false, number: 2 },
        { workspace_id: "w3", focused: false, number: 3 },
      ],
      panes: [
        { workspace_id: "w1", cwd: current, focused: true },
        { workspace_id: "w2", cwd: previous, focused: true },
        { workspace_id: "w3", cwd: older, focused: true },
      ],
    });

    const result = await runPicker("\r");
    const text = stripTerminalControls(result.stdout);

    expect(text.indexOf("current")).toBeLessThan(text.indexOf("previous"));
    expect(text.indexOf("previous")).toBeLessThan(text.indexOf("older"));
    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["workspace", "focus", "w2"],
    ]);
  });

  it("selects the previously focused workspace after focus events", async () => {
    const other = join(testDirectory, "other-example");
    const dotfiles = join(testDirectory, "dotfiles");
    writeSnapshotCache([
      {
        workspaceId: "w1",
        name: "other-example",
        panes: [
          {
            paneId: "w1:p1",
            cwd: other,
            branch: "main",
            focused: false,
            lastFocused: null,
          },
          { paneId: "w1:p2", cwd: other, branch: "main", focused: true, lastFocused: 100 },
        ],
      },
      {
        workspaceId: "w4",
        name: "dotfiles",
        panes: [{ cwd: dotfiles, branch: "main", focused: true, lastFocused: 1 }],
      },
      {
        workspaceId: "wA",
        name: "dotfiles",
        panes: [{ cwd: dotfiles, branch: "main", focused: true, lastFocused: 0 }],
      },
    ]);
    const workspaces = [
      {
        workspace_id: "w1",
        label: "other-example",
        active_tab_id: "w1:t2",
        number: 1,
      },
      { workspace_id: "w4", label: "dotfiles", active_tab_id: "w4:t1", number: 2 },
      { workspace_id: "wA", label: "dotfiles", active_tab_id: "wA:t1", number: 3 },
    ];
    const layouts = [
      { workspace_id: "w1", tab_id: "w1:t2", focused_pane_id: "w1:p2" },
      { workspace_id: "w4", tab_id: "w4:t1", focused_pane_id: "w4:p1" },
      { workspace_id: "wA", tab_id: "wA:t1", focused_pane_id: "wA:p1" },
    ];
    const panes = [
      { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", cwd: other },
      { workspace_id: "w1", tab_id: "w1:t2", pane_id: "w1:p2", cwd: other },
      { workspace_id: "w4", tab_id: "w4:t1", pane_id: "w4:p1", cwd: dotfiles },
      { workspace_id: "wA", tab_id: "wA:t1", pane_id: "wA:p1", cwd: dotfiles },
    ];
    writeHerdrSnapshot({
      focused_pane_id: "w4:p1",
      workspaces: workspaces.map((workspace) => ({
        ...workspace,
        focused: workspace.workspace_id === "w4",
      })),
      tabs: [],
      layouts,
      panes,
    });
    emitPluginEvent("workspace.focused", { workspace_id: "w4", workspace_cwd: dotfiles });
    writeHerdrSnapshot({
      focused_pane_id: "wA:p1",
      workspaces: workspaces.map((workspace) => ({
        ...workspace,
        focused: workspace.workspace_id === "wA",
      })),
      tabs: [],
      layouts,
      panes,
    });
    emitPluginEvent("workspace.focused", { workspace_id: "wA", workspace_cwd: dotfiles });
    clearHerdrCalls();

    await runPicker("\r");

    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["workspace", "focus", "w4"],
    ]);
  });

  it("selects the previous workspace instead of a newer historic path", async () => {
    const previous = join(testDirectory, "previous-workspace");
    const current = join(testDirectory, "current-workspace");
    const recentPath = join(testDirectory, "recent-path");
    const now = Date.now();
    writeSnapshotCache([
      {
        workspaceId: "w1",
        name: "previous-workspace",
        panes: [{ cwd: previous, branch: null, focused: true, lastFocused: now - 1 }],
      },
      {
        workspaceId: "w2",
        name: "current-workspace",
        panes: [{ cwd: current, branch: null, focused: true, lastFocused: now }],
      },
    ]);
    writeHistory([{ dir: recentPath, branch: null, lastFocused: now + 1 }]);
    writeHerdrSnapshot({
      focused_pane_id: "w2:p1",
      workspaces: [
        {
          workspace_id: "w1",
          label: "previous-workspace",
          active_tab_id: "w1:t1",
          focused: false,
          number: 1,
        },
        {
          workspace_id: "w2",
          label: "current-workspace",
          active_tab_id: "w2:t1",
          focused: true,
          number: 2,
        },
      ],
      tabs: [],
      layouts: [
        { workspace_id: "w1", tab_id: "w1:t1", focused_pane_id: "w1:p1" },
        { workspace_id: "w2", tab_id: "w2:t1", focused_pane_id: "w2:p1" },
      ],
      panes: [
        { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", cwd: previous },
        { workspace_id: "w2", tab_id: "w2:t1", pane_id: "w2:p1", cwd: current },
      ],
    });

    await runPicker("\r");

    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["workspace", "focus", "w1"],
    ]);
  });

  it("wraps upward from the first workspace to the last workspace", async () => {
    const first = join(testDirectory, "first");
    const last = join(testDirectory, "last");
    writeHistory([
      { dir: first, branch: null, lastFocused: Date.now() },
      { dir: last, branch: null, lastFocused: Date.now() - 1 },
    ]);

    await runPicker("\x1b[A\r");

    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["api", "snapshot"],
      ["workspace", "create", "--cwd", last, "--focus"],
    ]);
  });

  it("renders Today and Earlier sections in the popup", async () => {
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    writeHistory([
      { dir: join(testDirectory, "dotfiles"), branch: "main", lastFocused: now.getTime() },
      {
        dir: join(testDirectory, "checkout-web"),
        branch: null,
        lastFocused: yesterday.getTime(),
      },
    ]);

    const result = await runPicker("\r");
    const text = stripTerminalControls(result.stdout);

    expect(text).toContain("Today");
    expect(text).toContain("dotfiles");
    expect(text).toContain("[main]");
    expect(text).toContain("Earlier");
    expect(text).toContain("checkout-web");
  });

  it("restores the Today heading when g returns from the bottom", async () => {
    const now = Date.now();
    writeHistory(
      Array.from({ length: 50 }, (_, index) => ({
        dir: join(testDirectory, `workspace-${String(index).padStart(2, "0")}`),
        branch: null,
        lastFocused: now - index,
      })),
    );

    const result = await runPicker("Gg\r");
    const lastToday = result.stdout.lastIndexOf("Today");
    const lastBottomWorkspace = result.stdout.lastIndexOf("workspace-49");

    expect(lastToday).toBeGreaterThan(lastBottomWorkspace);
  });

  it.each([false, true])("pages with left/right arrows while search mode is %s", async (search) => {
    const entries = Array.from({ length: 30 }, (_, i) => ({
      dir: join(testDirectory, `workspace-${String(i).padStart(2, "0")}`),
      branch: null,
      lastFocused: Date.now() - i,
    }));
    writeHistory(entries);
    if (search) setWorkspaceState(entries[19], stateDirectory, "done");
    await runPicker(`${search ? "/workspace" : ""}\x1b[C\r`);
    expect(herdrCalls().at(-1)).toEqual([
      "workspace",
      "create",
      "--cwd",
      entries[19].dir,
      "--focus",
    ]);
    clearHerdrCalls();
    await runPicker(`${search ? "/workspace" : ""}\x1b[C\x1b[D\r`);
    expect(herdrCalls().at(-1)).toEqual([
      "workspace",
      "create",
      "--cwd",
      entries[0].dir,
      "--focus",
    ]);
  });

  it("marks a workspace done with d, persists it, and hides it without closing it", async () => {
    const done = join(testDirectory, "finished");
    const todo = join(testDirectory, "remaining");
    writeHistory([
      { dir: done, branch: null, lastFocused: Date.now() },
      { dir: todo, branch: null, lastFocused: Date.now() - 1 },
    ]);
    await runPicker("d\x1b");
    clearHerdrCalls();
    await runPicker("\r");
    expect(herdrCalls().at(-1)).toEqual(["workspace", "create", "--cwd", todo, "--focus"]);
    expect(herdrCalls().some((args) => args[1] === "close")).toBe(false);
  });

  it("finds done workspaces in search and restores todo when opened", async () => {
    const done = join(testDirectory, "finished");
    writeHistory([{ dir: done, branch: null, lastFocused: Date.now() }]);
    await runPicker("d\x1b");
    clearHerdrCalls();
    const result = await runPicker("/finished\r");
    expect(stripTerminalControls(result.stdout)).toContain("finished (done)");
    expect(herdrCalls().at(-1)).toEqual(["workspace", "create", "--cwd", done, "--focus"]);
    clearHerdrCalls();
    await runPicker("\r");
    expect(herdrCalls().at(-1)).toEqual(["workspace", "create", "--cwd", done, "--focus"]);
  });

  it("marks done and closes all tabs with D, then reopens through search", async () => {
    const dir = join(testDirectory, "finished");
    writeHistory([{ dir, branch: null, lastFocused: Date.now() }]);
    writeHerdrSnapshot({
      workspaces: [{ workspace_id: "w1", focused: true }],
      tabs: [
        { workspace_id: "w1", tab_id: "w1:t1" },
        { workspace_id: "w1", tab_id: "w1:t2" },
      ],
      panes: [{ workspace_id: "w1", cwd: dir, focused: true }],
    });
    await runPicker("D/finished\r");
    expect(herdrCalls()).toContainEqual(["workspace", "close", "w1"]);
    expect(herdrCalls().at(-1)).toEqual(["workspace", "create", "--cwd", dir, "--focus"]);
    const snapshot = JSON.parse(readFileSync(herdrStatePath, "utf8")).result.snapshot;
    expect(snapshot.workspaces).toEqual([]);
    expect(snapshot.tabs).toEqual([]);
  });

  it("handles D on a history-only workspace without attempting to close it", async () => {
    const finished = join(testDirectory, "finished");
    const remaining = join(testDirectory, "remaining");
    writeHistory([
      { dir: finished, branch: null, lastFocused: Date.now() },
      { dir: remaining, branch: null, lastFocused: Date.now() - 1 },
    ]);

    await runPicker("D\x1b");
    expect(herdrCalls()).toEqual([["api", "snapshot"]]);
    clearHerdrCalls();
    await runPicker("\r");
    expect(herdrCalls().at(-1)).toEqual(["workspace", "create", "--cwd", remaining, "--focus"]);
    clearHerdrCalls();
    const result = await runPicker("/finished\r");
    expect(stripTerminalControls(result.stdout)).toContain("finished (done)");
    expect(herdrCalls().at(-1)).toEqual(["workspace", "create", "--cwd", finished, "--focus"]);
    expect(herdrCalls().some((args) => args[1] === "close")).toBe(false);
  });

  it("ignores D when no workspace is selected", async () => {
    await runPicker("D\x1b");
    expect(herdrCalls()).toEqual([["api", "snapshot"]]);
  });

  it("keeps the workspace todo when closing it fails", async () => {
    const dir = join(testDirectory, "unfinished");
    writeHerdrSnapshot({
      workspaces: [{ workspace_id: "w1", focused: true }],
      panes: [{ workspace_id: "w1", cwd: dir, focused: true }],
    });
    pluginEnvironment.HERDR_MOCK_CLOSE_FAILURE = "1";
    const result = await runPicker("D\r");
    expect(stripTerminalControls(result.stdout)).toContain("workspace close w1");
    expect(herdrCalls()).toContainEqual(["workspace", "focus", "w1"]);
  });

  it("selects a remaining todo workspace after marking the last row done", async () => {
    const first = join(testDirectory, "first");
    const last = join(testDirectory, "last");
    writeHistory([
      { dir: first, branch: null, lastFocused: Date.now() },
      { dir: last, branch: null, lastFocused: Date.now() - 1 },
    ]);
    await runPicker("Gd\r");
    expect(herdrCalls().at(-1)).toEqual(["workspace", "create", "--cwd", first, "--focus"]);
  });

  it("keeps the active workspace done after the first use of the new state feature", async () => {
    const dir = join(testDirectory, "current");
    writeHerdrSnapshot({
      workspaces: [{ workspace_id: "w1", focused: true }],
      panes: [{ workspace_id: "w1", cwd: dir, focused: true }],
    });
    await runPicker("d\x1b");
    emitPluginEvent("workspace.focused", { workspace_id: "w1", workspace_cwd: dir });
    clearHerdrCalls();
    await runPicker("\r\x1b");
    expect(herdrCalls()).toEqual([["api", "snapshot"]]);
  });

  it("does not revive a done workspace on pane focus, but revives it when switching back", async () => {
    const dir = join(testDirectory, "finished");
    const other = join(testDirectory, "other");
    writeHerdrSnapshot({
      workspaces: [{ workspace_id: "w1", focused: true }, { workspace_id: "w2" }],
      panes: [
        { workspace_id: "w1", cwd: dir, focused: true },
        { workspace_id: "w2", cwd: other, focused: true },
      ],
    });
    emitPluginEvent("workspace.focused", { workspace_id: "w1", workspace_cwd: dir });
    await runPicker("/finished\r");
    await runPicker("gd\x1b");
    emitPluginEvent("workspace.focused", { workspace_id: "w1", workspace_cwd: dir });
    clearHerdrCalls();
    await runPicker("/finished\x1b");
    // Search includes done entries; default still excludes this workspace.
    clearHerdrCalls();
    await runPicker("\r");
    expect(herdrCalls()).toContainEqual(["workspace", "focus", "w2"]);
    emitPluginEvent("workspace.focused", { workspace_id: "w2", workspace_cwd: other });
    emitPluginEvent("workspace.focused", { workspace_id: "w1", workspace_cwd: dir });
    clearHerdrCalls();
    await runPicker("g\r");
    expect(herdrCalls()).toContainEqual(["workspace", "focus", "w1"]);
  });

  it("renders a key legend at the bottom of the picker", async () => {
    const remembered = join(testDirectory, "remembered");
    writeHistory([{ dir: remembered, branch: null, lastFocused: Date.now() }]);

    const result = await runPicker("\r");

    expect(stripTerminalControls(result.stdout)).toContain(
      "↑/↓ select • ←/→ page • g/G top/bottom • d done • D done+close • enter open • / search • esc close",
    );
  });

  it("finds a workspace through a historic directory used by its non-selected pane", async () => {
    const current = join(testDirectory, "current");
    const historic = join(testDirectory, "historic");
    writeHistory([{ dir: historic, branch: null, lastFocused: Date.now() - 1 }]);
    writeHerdrSnapshot({
      focused_pane_id: "w1:p1",
      workspaces: [
        {
          workspace_id: "w1",
          label: "current",
          active_tab_id: "w1:t1",
          focused: true,
          number: 1,
        },
      ],
      tabs: [],
      layouts: [{ workspace_id: "w1", tab_id: "w1:t1", focused_pane_id: "w1:p1" }],
      panes: [
        { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", cwd: current },
        { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p2", cwd: historic },
      ],
    });

    await runPicker("/historic\r");

    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["workspace", "focus", "w1"],
    ]);
  });

  it("focuses an open workspace when a pane uses the selected directory", async () => {
    const nested = join(testDirectory, "one", "nested");
    writeHistory([{ dir: nested, branch: null, lastFocused: Date.now() }]);
    writeHerdrSnapshot({
      workspaces: [{ workspace_id: "w1", focused: true, number: 1 }],
      panes: [{ workspace_id: "w1", cwd: nested, focused: true }],
    });

    await runPicker("\r");

    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["workspace", "focus", "w1"],
    ]);
  });

  it("creates a workspace when the selected directory is not open", async () => {
    const remembered = join(testDirectory, "remembered");
    writeHistory([{ dir: remembered, branch: null, lastFocused: Date.now() }]);

    await runPicker("\r");

    expect(herdrCalls()).toEqual([
      ["api", "snapshot"],
      ["api", "snapshot"],
      ["workspace", "create", "--cwd", remembered, "--focus"],
    ]);
  });

  it("applies Herdr's built-in theme and custom color overrides", async () => {
    const remembered = join(testDirectory, "remembered");
    const second = join(testDirectory, "second");
    writeHistory([
      { dir: remembered, branch: "main", lastFocused: Date.now() },
      { dir: second, branch: null, lastFocused: Date.now() - 1 },
    ]);
    writeFileSync(
      herdrConfigPath,
      '[theme]\nname = "one-light"\n\n[theme.custom]\naccent = "#ff0000"\npanel_bg = "#0000ff"\noverlay0 = "#00ff00"\ntext = "#123456"\n',
    );

    const result = await runPicker("\r");

    expect(result.stdout).toContain("\x1b]4;1;rgb:ff/00/00\x1b\\");
    expect(result.stdout).toContain("\x1b]4;4;rgb:00/00/ff\x1b\\");
    expect(result.stdout).toContain("\x1b]4;2;rgb:00/ff/00\x1b\\");
    expect(result.stdout).toContain("\x1b]4;236;rgb:12/34/56\x1b\\");
    expect(result.stdout).toContain("\x1b[44;32mToday");
    expect(result.stdout).toContain("\x1b[44;31m   > remembered");
    expect(result.stdout).toContain("\x1b[44;38;5;236m     second");
  });

  it("applies Herdr's dark auto-switch theme when the terminal reports no appearance", async () => {
    const remembered = join(testDirectory, "remembered");
    writeHistory([{ dir: remembered, branch: null, lastFocused: Date.now() }]);
    writeFileSync(
      herdrConfigPath,
      '[theme]\nauto_switch = true\ndark_name = "one-dark"\nlight_name = "one-light"\n\n[theme.custom.dark]\naccent = "#ff00ff"\n',
    );

    const result = await runPicker("\r");

    expect(result.stdout).toContain("\x1b[48;5;236;35m   > remembered");
  });
});

/**
 * @param {string} eventName
 * @param {Record<string, unknown>} context
 */
function emitPluginEvent(eventName, context) {
  const manifest = /** @type {any} */ (
    parse(readFileSync(join(pluginDirectory, "herdr-plugin.toml"), "utf8"))
  );
  const event = manifest.events?.find((/** @type {any} */ candidate) => candidate.on === eventName);
  expect(event, `missing ${eventName} plugin event`).toBeDefined();
  const [command, ...args] = event.command;
  const result = spawnSync(command, args, {
    cwd: pluginDirectory,
    encoding: "utf8",
    env: { ...pluginEnvironment, HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify(context) },
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
}

/**
 * @param {string} script
 * @param {Record<string, unknown>} [context]
 */
function runPlugin(script, context = {}) {
  const result = spawnSync(process.execPath, [join(pluginDirectory, script)], {
    cwd: pluginDirectory,
    encoding: "utf8",
    env: { ...pluginEnvironment, HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify(context) },
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
}

/**
 * @param {string} input
 * @returns {{stdout: string, stderr: string}}
 */
function runPicker(input) {
  const result = spawnSync(process.execPath, [join(pluginDirectory, "picker.js")], {
    cwd: pluginDirectory,
    encoding: "utf8",
    env: pluginEnvironment,
    input,
    timeout: 10000,
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return { stdout: result.stdout, stderr: result.stderr };
}

/**
 * @param {{
 *   focused_pane_id?: string,
 *   focused_workspace_id?: string,
 *   focused_tab_id?: string,
 *   workspaces: unknown[],
 *   tabs?: unknown[],
 *   layouts?: unknown[],
 *   panes: unknown[]
 * }} snapshot
 */
function writeHerdrSnapshot(snapshot) {
  const panes = snapshot.panes.map((pane, index) => {
    const value = /** @type {any} */ (pane);
    return {
      ...value,
      pane_id: value.pane_id ?? `${value.workspace_id}:p-test-${index + 1}`,
    };
  });
  writeFileSync(
    herdrStatePath,
    `${JSON.stringify({ result: { panes, snapshot: { ...snapshot, panes } } })}\n`,
  );
}

/** @param {Array<{dir: string, branch: string | null, lastFocused: number}>} entries */
function writeHistory(entries) {
  writeFileSync(
    join(stateDirectory, "workspaces.jsonl"),
    entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
  );
}

/** @param {Array<any>} entries */
function writeSnapshotCache(entries) {
  const withPaneIds = entries.map((workspace) => ({
    ...workspace,
    panes: workspace.panes.map((/** @type {any} */ pane, /** @type {number} */ index) => ({
      paneId: pane.paneId ?? `${workspace.workspaceId}:p${index + 1}`,
      ...pane,
    })),
  }));
  writeFileSync(
    join(stateDirectory, "herdr-snapshot.jsonl"),
    withPaneIds.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
  );
}

/** @returns {Array<any>} */
function snapshotEntries() {
  const file = join(stateDirectory, "herdr-snapshot.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** @param {(snapshot: Array<any>) => boolean} predicate */
function waitForSnapshot(predicate) {
  waitForCondition(() => predicate(snapshotEntries()));
  expect(snapshotEntries(), "background snapshot refresh did not finish").toSatisfy(predicate);
}

/** @param {string} file */
function waitForFile(file) {
  waitForCondition(() => existsSync(file));
}

/** @param {() => boolean} predicate */
function waitForCondition(predicate) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (predicate()) return;
  }
  expect(predicate(), "background process did not reach the expected state").toBe(true);
}

function refreshOwnerPid() {
  const ownerPath = join(stateDirectory, "snapshot-refresh.json");
  if (!existsSync(ownerPath)) return undefined;
  try {
    const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
    return typeof owner?.pid === "number" ? owner.pid : undefined;
  } catch {
    return undefined;
  }
}

/** @param {number | undefined} pid */
function processIsRunning(pid) {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stopSnapshotRefresh() {
  const ownerPath = join(stateDirectory, "snapshot-refresh.json");
  if (!existsSync(ownerPath)) return;
  try {
    const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
    if (typeof owner?.pid === "number") process.kill(-owner.pid, "SIGTERM");
  } catch {
    // The refresh already stopped.
  }
}

/** @param {string} file */
function readLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
}

/** @returns {Array<{dir: string, branch: string | null, lastFocused: number}>} */
function historyEntries() {
  return readFileSync(join(stateDirectory, "workspaces.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** @returns {string[][]} */
function herdrCalls() {
  return readFileSync(herdrLogPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function clearHerdrCalls() {
  writeFileSync(herdrLogPath, "");
}

/**
 * @param {string} name
 * @param {string} branch
 */
function createGitDirectory(name, branch) {
  const directory = join(testDirectory, name);
  mkdirSync(directory);
  const result = spawnSync("git", ["init", "--quiet", "--initial-branch", branch], {
    cwd: directory,
    encoding: "utf8",
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return directory;
}

/** @param {string} value */
function stripTerminalControls(value) {
  return value
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\x00-\x08\x0b-\x1f\x7f]/g, "");
}
