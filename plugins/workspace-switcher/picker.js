#!/usr/bin/env node
// @ts-check

import "./runtime.js";
import { Box, Screen, escape } from "@unblessed/core";
import {
  currentWorkspaceDirectories,
  closeWorkspace,
  focusWorkspace,
  openWorkspace,
  readSnapshot,
  readSnapshotAsync,
} from "./herdr.js";
import { WorkspacePickerModel } from "./model.js";
import { watchPickerFocus } from "./picker-lifecycle.js";
import { mergeCurrentWorkspaces, readWorkspaceHistory } from "./store.js";
import {
  applyWorkspaceStates,
  recordWorkspaceActivation,
  setWorkspaceState,
} from "./workspace-state.js";
import {
  buildWorkspaceSnapshot,
  cancelWorkspaceSnapshotRefresh,
  markWorkspaceFocused,
  readWorkspaceSnapshot,
  startWorkspaceSnapshotRefresh,
  writeWorkspaceSnapshot,
} from "./snapshot.js";
import { applyTerminalThemePalette, readWorkspaceSwitcherTheme } from "./theme.js";
import { buildWorkspaceRows, workspaceEntryName } from "./view.js";

const theme = await readWorkspaceSwitcherTheme();
applyTerminalThemePalette(theme);
const KEY_LEGEND =
  "↑/↓ select • ←/→ page • g/G top/bottom • d done • D done+close • enter open • / search • esc close";
const stateDirectory = requiredEnvironment("HERDR_PLUGIN_STATE_DIR");
const initialSnapshot = readSnapshot();
const currentWorkspaces = buildWorkspaceSnapshot(
  initialSnapshot,
  readWorkspaceSnapshot(stateDirectory),
);
const focusedWorkspaceIdValue = initialSnapshot.workspaces.find(
  (workspace) => workspace.focused,
)?.workspace_id;
const focusedWorkspaceId =
  typeof focusedWorkspaceIdValue === "string" ? focusedWorkspaceIdValue : undefined;
const history = mergeCurrentWorkspaces(currentWorkspaces, readWorkspaceHistory(stateDirectory));
const activeEntry = [...history.today, ...history.earlier].find(
  (entry) => entry.workspaceId === focusedWorkspaceId,
);
if (activeEntry?.workspaceId) recordWorkspaceActivation(activeEntry, stateDirectory);
const model = new WorkspacePickerModel(applyWorkspaceStates(history, stateDirectory));
const currentDirectory = currentWorkspaceDirectories(initialSnapshot)[0]?.dir;
const previousWorkspaceIndex = model.entries.findIndex(
  (entry) => entry.workspaceId && entry.workspaceId !== focusedWorkspaceId,
);
const lastUsedIndex =
  previousWorkspaceIndex >= 0
    ? previousWorkspaceIndex
    : model.entries.findIndex((entry) => entry.dir !== currentDirectory);
if (lastUsedIndex >= 0) model.selectedIndex = lastUsedIndex;
let scrollOffset = 0;
let errorMessage = "";
let stopFocusWatcher = () => {};

const screen = new Screen({ smartCSR: true, title: "Herdr workspaces" });
const content = new Box({
  parent: screen,
  top: 0,
  left: 0,
  right: 0,
  bottom: 1,
  tags: true,
  scrollable: true,
  alwaysScroll: true,
  style: { bg: theme.background, fg: theme.text },
});
const status = new Box({
  parent: screen,
  left: 0,
  right: 0,
  bottom: 0,
  height: 1,
  tags: true,
  style: { bg: theme.background, fg: theme.muted },
});

screen.on("keypress", handleKeypress);

/**
 * @param {string | undefined} character
 * @param {import("@unblessed/core").KeyEvent} key
 */
function handleKeypress(character, key) {
  if (key.full === "C-c") close();

  if (model.searchMode) {
    if (key.name === "escape") {
      model.clearSearch();
    } else if (key.name === "enter") {
      selectWorkspace();
      return;
    } else if (key.name === "up") {
      model.move(-1);
    } else if (key.name === "down") {
      model.move(1);
    } else if (key.name === "right" || key.name === "left") {
      model.move((key.name === "right" ? 1 : -1) * Math.max(1, Math.floor(content.height / 2)));
    } else if (key.name === "backspace") {
      model.backspaceSearch();
    } else if (isSearchCharacter(character)) {
      model.appendSearch(character);
    } else {
      return;
    }
    render();
    return;
  }

  if (key.name === "escape") {
    close();
  } else if (character === "/") {
    model.startSearch();
    render();
  } else if (key.name === "enter") {
    selectWorkspace();
  } else if (key.name === "up") {
    model.move(-1);
    render();
  } else if (key.name === "down") {
    model.move(1);
    render();
  } else if (key.name === "right" || key.name === "left") {
    model.move((key.name === "right" ? 1 : -1) * Math.max(1, Math.floor(content.height / 2)));
    render();
  } else if (character === "d" || character === "D") {
    markDone(character === "D");
  } else if (character === "g") {
    model.selectedIndex = 0;
    render();
  } else if (character === "G") {
    model.selectedIndex = Math.max(0, model.entries.length - 1);
    render();
  }
}

render();
const refreshProcess = startWorkspaceSnapshotRefresh(
  currentWorkspaces,
  stateDirectory,
  focusedWorkspaceId,
);
stopFocusWatcher = watchPickerFocus({
  snapshot: initialSnapshot,
  context: JSON.parse(process.env.HERDR_PLUGIN_CONTEXT_JSON ?? "{}"),
  readSnapshot: readSnapshotAsync,
  onBlur: () => {
    stopRefresh();
    close();
  },
});

function stopRefresh() {
  cancelWorkspaceSnapshotRefresh(stateDirectory);
  // The child may not have written its ownership file yet.
  if (
    refreshProcess.pid &&
    refreshProcess.exitCode === null &&
    refreshProcess.signalCode === null
  ) {
    try {
      process.kill(-refreshProcess.pid, "SIGTERM");
    } catch {
      /* The refresh already stopped. */
    }
  }
}

function render() {
  const rows = buildWorkspaceRows(model.filteredHistory, model.selectedIndex);
  content.setContent(rows.map(renderRow).join("\n"));

  const selectedRow = rows.findIndex((row) => row.kind === "entry" && row.selected);
  const visibleRows = Math.max(1, content.height);
  if (model.selectedIndex === 0) {
    scrollOffset = 0;
  } else if (selectedRow < scrollOffset) {
    scrollOffset = selectedRow;
  } else if (selectedRow >= scrollOffset + visibleRows) {
    scrollOffset = selectedRow - visibleRows + 1;
  }
  scrollOffset = Math.max(0, scrollOffset);
  content.scrollTo?.(scrollOffset);

  if (errorMessage) {
    status.setContent(`{${theme.error}-fg} ${escape(errorMessage)}{/}`);
  } else if (model.searchMode) {
    status.setContent(`{${theme.muted}-fg} / ${escape(model.searchQuery)}_{/}`);
  } else {
    status.setContent(`{${theme.muted}-fg} ${KEY_LEGEND}{/}`);
  }
  screen.render();
}

/** @param {import("./view.js").WorkspaceRow} row */
function renderRow(row) {
  if (row.kind === "heading") return `{${theme.muted}-fg}${row.text}{/}`;
  if (row.kind === "spacer") return "";

  const prefix = row.selected ? "   > " : "     ";
  const color = row.selected ? theme.accent : theme.text;
  const branch = row.entry.branch ? `{${theme.muted}-fg} [${escape(row.entry.branch)}]{/}` : "";
  const name = workspaceEntryName(row.entry);
  return `{${color}-fg}${prefix}${escape(name)}{/}${branch}`;
}

function selectWorkspace() {
  const selected = model.selectedEntry();
  if (!selected) return;
  try {
    if (selected.workspaceId) {
      focusWorkspace(selected.workspaceId);
      stopRefresh();
      const workspaces = buildWorkspaceSnapshot(
        initialSnapshot,
        readWorkspaceSnapshot(stateDirectory),
      );
      markWorkspaceFocused(workspaces, selected.workspaceId);
      writeWorkspaceSnapshot(workspaces, stateDirectory);
    } else {
      openWorkspace(selected.dir, readSnapshot());
    }
    setWorkspaceState(selected, stateDirectory, "todo");
    close();
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
    render();
  }
}

/** @param {boolean} closeTabs */
function markDone(closeTabs) {
  const selected = model.selectedEntry();
  if (!selected) return;
  try {
    setWorkspaceState(selected, stateDirectory, "done");
    if (closeTabs && selected.workspaceId) {
      stopRefresh();
      try {
        closeWorkspace(selected.workspaceId);
      } catch (error) {
        setWorkspaceState(selected, stateDirectory, "todo");
        throw error;
      }
      const id = selected.workspaceId;
      initialSnapshot.workspaces = initialSnapshot.workspaces.filter(
        (workspace) => workspace.workspace_id !== id,
      );
      initialSnapshot.panes = initialSnapshot.panes.filter((pane) => pane.workspace_id !== id);
      initialSnapshot.tabs = initialSnapshot.tabs?.filter((tab) => tab.workspace_id !== id);
      initialSnapshot.layouts = initialSnapshot.layouts?.filter(
        (layout) => layout.workspace_id !== id,
      );
      writeWorkspaceSnapshot(
        buildWorkspaceSnapshot(initialSnapshot, readWorkspaceSnapshot(stateDirectory)),
        stateDirectory,
      );
      delete selected.workspaceId;
    }
    selected.state = "done";
    model.selectedIndex = Math.min(model.selectedIndex, Math.max(0, model.entries.length - 1));
    errorMessage = "";
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
  }
  render();
}

function close() {
  stopFocusWatcher();
  screen.destroy();
  process.exit(0);
}

/**
 * @param {unknown} character
 * @returns {character is string}
 */
function isSearchCharacter(character) {
  return typeof character === "string" && /^[a-zA-Z0-9\-_./@ {}#~+=]$/.test(character);
}

/** @param {string} name */
function requiredEnvironment(name) {
  const value = process.env[name];
  if (!value) throw new Error(`missing environment variable: ${name}`);
  return value;
}
