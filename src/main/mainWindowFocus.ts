// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-14.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Quick Chat handoff window presentation. This is the Windows/Electron
// adaptation of the key-panel behavior in Tivano macOS v3.2.2
// Tivano/App/QuickChat/QuickChatPanel.swift: a failed attachment handoff keeps
// the panel key long enough for its notice to be read instead of hiding it as
// an ordinary click-away.

export interface MainWindowFocusTarget {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  showInactive(): void;
  moveTop(): void;
  focus(): void;
}

export interface QuickPanelFocusTarget {
  isDestroyed(): boolean;
  isVisible(): boolean;
  focus(): void;
}

/** Present the main window for a Quick Chat handoff. When a failed download
 *  keeps the panel open, the main window is shown inactive so focusing it can
 *  never trip the panel's ordinary blur-hide; the panel keeps key focus until
 *  the user acknowledges the marked chip or clicks away. */
export function presentMainWindowForQuickHandoff(
  win: MainWindowFocusTarget | null | undefined,
  quickWin: QuickPanelFocusTarget | null | undefined,
  preserveQuickPanel: boolean,
): void {
  if (!win || win.isDestroyed()) return;
  const preserve = preserveQuickPanel === true &&
    !!quickWin &&
    !quickWin.isDestroyed() &&
    quickWin.isVisible();
  if (preserve) {
    win.showInactive();
    win.moveTop();
    quickWin.focus();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
