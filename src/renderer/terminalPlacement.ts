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
  /** Where a closed terminal reappears on the next toggle. */
  prefersDocked: boolean;
}

export type PlacementAction =
  | { type: "toggleTerminal" }
  | { type: "toggleGit" }
  | { type: "toggleToolbox" }
  | { type: "closeToolbox" }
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
    case "selectTab":
      return s.toolboxTab === a.tab ? s : { ...s, toolboxTab: a.tab };
    case "toggleToolboxTab":
      if (s.toolboxOpen && s.toolboxTab === a.tab) return { ...s, toolboxOpen: false };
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
      return s.toolboxOpen || s.toolboxTab !== "outputs"
        ? { ...s, toolboxOpen: false, toolboxTab: "outputs" }
        : s;
  }
}
