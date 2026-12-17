// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-43 terminal placement (v3.0.26 ThreadRuntime toggleTerminal /
// dockTerminalToBottom / moveTerminalToChest): the terminal lives either in
// the Toolbox's Terminal tab or docked at the bottom of the chat, never
// both. The bottom dock slot stays shared with the Git panel. Windows
// keeps the docked drawer as the initial preference so the existing
// Terminal capsule and Ctrl+J behave as before until the user moves the
// terminal into the Toolbox.

export type DockSlot = "terminal" | "git" | null;
export type ToolboxTab = "outputs" | "changes" | "terminal";

export interface TerminalPlacement {
  dock: DockSlot;
  toolboxOpen: boolean;
  toolboxTab: ToolboxTab;
  /** v3.4.0 isChestPinned — outside clicks and thread switches dismiss an
   *  unpinned Toolbox; pinning keeps it floating until its close button. */
  toolboxPinned: boolean;
  /** Where a closed terminal reappears on the next toggle. */
  prefersDocked: boolean;
}

export type PlacementAction =
  | { type: "toggleTerminal" }
  | { type: "toggleGit" }
  | { type: "toggleToolbox" }
  | { type: "closeToolbox" }
  | { type: "toggleToolboxPin" }
  | { type: "selectTab"; tab: ToolboxTab }
  | { type: "toggleToolboxTab"; tab: ToolboxTab }
  | { type: "dockToBottom" }
  | { type: "moveToToolbox" }
  | { type: "hideDocked" }
  | { type: "showTerminal" }
  | { type: "threadSwitched" };

export const INITIAL_PLACEMENT: TerminalPlacement = {
  dock: null,
  toolboxOpen: false,
  toolboxTab: "outputs",
  toolboxPinned: false,
  prefersDocked: true,
};

/** The Toolbox hosts the live terminal only while it is not docked. */
export function terminalInToolbox(s: TerminalPlacement): boolean {
  return s.toolboxOpen && s.toolboxTab === "terminal" && s.dock !== "terminal";
}

export function terminalShown(s: TerminalPlacement): boolean {
  return s.dock === "terminal" || terminalInToolbox(s);
}

export function placementReducer(s: TerminalPlacement, a: PlacementAction): TerminalPlacement {
  switch (a.type) {
    case "toggleTerminal":
      if (s.dock === "terminal") return { ...s, dock: null };
      if (s.toolboxOpen && s.toolboxTab === "terminal") return { ...s, toolboxOpen: false };
      if (s.toolboxOpen) return { ...s, toolboxTab: "terminal" };
      if (s.prefersDocked) return { ...s, dock: "terminal" };
      return { ...s, toolboxOpen: true, toolboxTab: "terminal" };
    case "toggleGit":
      return { ...s, dock: s.dock === "git" ? null : "git" };
    case "toggleToolbox":
      return { ...s, toolboxOpen: !s.toolboxOpen };
    case "closeToolbox":
      return s.toolboxOpen ? { ...s, toolboxOpen: false } : s;
    case "toggleToolboxPin":
      return { ...s, toolboxPinned: !s.toolboxPinned };
    case "selectTab":
      return s.toolboxTab === a.tab ? s : { ...s, toolboxTab: a.tab };
    case "toggleToolboxTab":
      // Frozen ChatChromeBranchTag: tapping the branch for the already-open
      // Changes tab dismisses only the unpinned chest; a pinned chest stays.
      if (s.toolboxOpen && s.toolboxTab === a.tab) {
        return s.toolboxPinned ? s : { ...s, toolboxOpen: false };
      }
      return { ...s, toolboxOpen: true, toolboxTab: a.tab };
    case "dockToBottom":
      return { ...s, prefersDocked: true, toolboxOpen: false, dock: "terminal" };
    case "moveToToolbox":
      return {
        ...s,
        prefersDocked: false,
        dock: s.dock === "terminal" ? null : s.dock,
        toolboxOpen: true,
        toolboxTab: "terminal",
      };
    case "hideDocked":
      return s.dock === "terminal" ? { ...s, dock: null } : s;
    case "showTerminal":
      return terminalShown(s) ? s : placementReducer(s, { type: "toggleTerminal" });
    case "threadSwitched":
      // Frozen onChange(threadID): an unpinned chest closes on a thread
      // switch. The selected tab itself is runtime state and is not reset;
      // a pinned chest simply floats across the switch unchanged.
      return s.toolboxOpen && !s.toolboxPinned ? { ...s, toolboxOpen: false } : s;
  }
}
