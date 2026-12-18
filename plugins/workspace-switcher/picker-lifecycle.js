// @ts-check

/** @typedef {import('./herdr.js').HerdrSnapshot} HerdrSnapshot */

/** @param {HerdrSnapshot} snapshot */
function focusedLocation(snapshot) {
  const workspace = snapshot.workspaces.find((entry) =>
    snapshot.focused_workspace_id
      ? entry.workspace_id === snapshot.focused_workspace_id
      : entry.focused,
  );
  const workspaceId = snapshot.focused_workspace_id ?? workspace?.workspace_id;
  const tabId = snapshot.focused_tab_id ?? workspace?.active_tab_id;
  return {
    workspaceId: typeof workspaceId === "string" ? workspaceId : undefined,
    tabId: typeof tabId === "string" ? tabId : undefined,
  };
}

/**
 * @param {{
 *   snapshot: HerdrSnapshot,
 *   context?: {workspace_id?: unknown, tab_id?: unknown},
 *   readSnapshot: () => Promise<HerdrSnapshot>,
 *   onBlur: () => void,
 * }} options
 * @returns {() => void}
 */
export function watchPickerFocus({ snapshot, context = {}, readSnapshot, onBlur }) {
  const initial = focusedLocation(snapshot);
  const workspaceId =
    typeof context.workspace_id === "string" ? context.workspace_id : initial.workspaceId;
  const tabId = typeof context.tab_id === "string" ? context.tab_id : initial.tabId;
  if (!workspaceId && !tabId) return () => {};
  let stopped = false;
  /** @type {ReturnType<typeof setTimeout>} */
  let timer;

  function stop() {
    stopped = true;
    clearTimeout(timer);
  }

  function schedule() {
    timer = setTimeout(check, 500);
    timer.unref();
  }

  async function check() {
    /** @type {HerdrSnapshot} */
    let current;
    try {
      current = await readSnapshot();
    } catch {
      if (!stopped) {
        stop();
        onBlur();
      }
      return;
    }
    if (stopped) return;
    const focused = focusedLocation(current);
    if (
      (workspaceId !== undefined && focused.workspaceId !== workspaceId) ||
      (tabId !== undefined && focused.tabId !== tabId)
    ) {
      stop();
      onBlur();
      return;
    }
    schedule();
  }

  schedule();
  return stop;
}
