// @ts-check

import { afterEach, describe, expect, it, vi } from "vitest";
import { watchPickerFocus } from "../plugins/workspace-switcher/picker-lifecycle.js";

/** @typedef {import('../plugins/workspace-switcher/herdr.js').HerdrSnapshot} HerdrSnapshot */

/** @type {HerdrSnapshot} */
const original = {
  focused_workspace_id: "w1",
  focused_tab_id: "w1:t1",
  workspaces: [{ workspace_id: "w1", focused: true, active_tab_id: "w1:t1" }],
  panes: [],
};

afterEach(() => {
  vi.useRealTimers();
});

describe("workspace picker lifecycle", () => {
  it.each([
    [
      "workspace creation with focus",
      {
        ...original,
        focused_workspace_id: "w2",
        focused_tab_id: "w2:t1",
        workspaces: [...original.workspaces, { workspace_id: "w2" }],
      },
    ],
    [
      "workspace focus change",
      { ...original, focused_workspace_id: "w2", focused_tab_id: "w2:t1" },
    ],
    ["tab focus change", { ...original, focused_tab_id: "w1:t2" }],
    ["closing the last workspace", { workspaces: [], panes: [] }],
  ])("closes its own picker after %s", async (_description, snapshot) => {
    vi.useFakeTimers();
    const onBlur = vi.fn();
    const readSnapshot = vi.fn().mockResolvedValue(snapshot);
    watchPickerFocus({ snapshot: original, readSnapshot, onBlur });

    await vi.advanceTimersByTimeAsync(500);

    expect(onBlur).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(readSnapshot).toHaveBeenCalledTimes(1);
    expect(onBlur).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "a workspace is created without focus",
      { ...original, workspaces: [...original.workspaces, { workspace_id: "w2", focused: false }] },
    ],
    ["a different pane gains focus in the same tab", { ...original, focused_pane_id: "w1:p2" }],
  ])("keeps the picker open when %s", async (_description, snapshot) => {
    vi.useFakeTimers();
    const onBlur = vi.fn();
    const readSnapshot = vi.fn().mockResolvedValue(snapshot);
    const stop = watchPickerFocus({ snapshot: original, readSnapshot, onBlur });

    await vi.advanceTimersByTimeAsync(1000);

    expect(readSnapshot).toHaveBeenCalledTimes(2);
    expect(onBlur).not.toHaveBeenCalled();
    stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(readSnapshot).toHaveBeenCalledTimes(2);
  });

  it("uses the opening context if focus changes before the picker starts", async () => {
    vi.useFakeTimers();
    const onBlur = vi.fn();
    watchPickerFocus({
      context: { workspace_id: "w1", tab_id: "w1:t1" },
      snapshot: { ...original, focused_workspace_id: "w2", focused_tab_id: "w2:t1" },
      readSnapshot: vi
        .fn()
        .mockResolvedValue({ ...original, focused_workspace_id: "w2", focused_tab_id: "w2:t1" }),
      onBlur,
    });

    await vi.advanceTimersByTimeAsync(500);

    expect(onBlur).toHaveBeenCalledTimes(1);
  });

  it("supports snapshots with focus recorded on workspaces instead of top-level IDs", async () => {
    vi.useFakeTimers();
    const onBlur = vi.fn();
    const snapshot = { workspaces: original.workspaces, panes: [] };
    watchPickerFocus({
      snapshot,
      readSnapshot: vi.fn().mockResolvedValue({
        workspaces: [{ ...original.workspaces[0], active_tab_id: "w1:t2" }],
        panes: [],
      }),
      onBlur,
    });

    await vi.advanceTimersByTimeAsync(500);

    expect(onBlur).toHaveBeenCalledTimes(1);
  });

  it("closes safely when it cannot check focus", async () => {
    vi.useFakeTimers();
    const onBlur = vi.fn();
    const readSnapshot = vi.fn().mockRejectedValue(new Error("Herdr is unreachable"));
    watchPickerFocus({ snapshot: original, readSnapshot, onBlur });

    await vi.advanceTimersByTimeAsync(1000);

    expect(onBlur).toHaveBeenCalledTimes(1);
    expect(readSnapshot).toHaveBeenCalledTimes(1);
  });

  it("does not overlap checks or act on an in-flight response after stopping", async () => {
    vi.useFakeTimers();
    /** @type {(snapshot: HerdrSnapshot) => void} */
    let respond = () => {};
    const readSnapshot = vi.fn(
      () =>
        new Promise((resolve) => {
          respond = resolve;
        }),
    );
    const onBlur = vi.fn();
    const stop = watchPickerFocus({ snapshot: original, readSnapshot, onBlur });
    await vi.advanceTimersByTimeAsync(2000);
    expect(readSnapshot).toHaveBeenCalledTimes(1);

    stop();
    respond({ workspaces: [], panes: [] });
    await vi.advanceTimersByTimeAsync(1000);

    expect(onBlur).not.toHaveBeenCalled();
    expect(readSnapshot).toHaveBeenCalledTimes(1);
  });
});
