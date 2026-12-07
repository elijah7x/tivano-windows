# Visual check

Every pull request that changes what a user sees is checked on captures of the real window, next to captures of Tivano for macOS v3.2.2 in the same state. Unit tests and page-only screenshots do not show the window frame, the caption buttons or a menu bar, so they cannot replace this step. The rule itself is in [AGENTS.md](../../AGENTS.md); this file explains the tool.

## Run the tour

On a Windows 11 desktop where a user is signed in (not a locked or disconnected session):

```powershell
npm run build
node scripts/visual/tour.mjs --out <folder outside the repository> [--scenes chat,settings] [--modes light,dark]
```

- The tour starts isolated instances of the built app with synthetic data: a demo project with a Git repository and uncommitted edits, three chats with finished turns, and sub-agents from the built-in demo provider. It never reads real accounts, credentials or user data, and nothing from the calling shell (`TIVANO_*` variables) reaches the app.
- Each scene runs in light and dark unless `--modes` says otherwise. Captures go to `<out>/light/<scene>[-<part>].png` and `<out>/dark/…`, with `manifest.json` listing every file, the scale factor, the window size and the commit.
- `--scale 1` approximates 100% scaling on a 200% display. The issue acceptance asks for real display settings where it names them; the manifest records which one was used.
- `--list` prints the scenes and the macOS captures to compare them with.
- The output folder must be new or empty. To run again into the same folder, pass `--replace`; it removes only the files the earlier manifest lists.

## When a scene fails

A scene fails instead of saving a capture when:

- the app shows a different number of chats than were seeded, or set the seeded store aside (a fallback to an empty store),
- an error banner (`role="alert"`) is visible,
- the screen does not show the window as the page drew it, because another window is in front or the desktop is locked or disconnected,
- the page throws an error, or a control the scene needs is missing.

The exit code is 1 when any scene failed. A failed capture is saved as `FAILED-<scene>.png` for diagnosis only.

## Keeping the drivers current

Scenes reach the UI through keyboard shortcuts from `src/shared/shortcuts.ts` where possible, and otherwise through the `HOOKS` table at the top of `tour.mjs`. Settings pages are found through `data-settings-page`, composer popovers through buttons with `aria-haspopup` or `aria-expanded`. A pull request that rebuilds one of these surfaces keeps these attributes or updates the hook in the same pull request, then runs the scenes that use it.

## Compare with macOS

The macOS captures are kept outside the repository, next to the read-only reference checkout; their `README.txt` names the scenes and pages. `node scripts/visual/tour.mjs --list` shows which macOS capture belongs to each scene. Put both side by side and look at layout, sizes, spacing, colors, wording, icons and controls, in light and dark. Differences that the issue or `AGENTS.md` allows as Windows adaptations (caption buttons drawn by Windows, Windows key names, the Windows system font) are named as such.

## In the pull request

Add a `Visual check` section to the pull request body. Name the scenes you ran before and after the change, then list every difference from macOS that remains, in words. Do not commit captures and do not attach them to the pull request; they stay on the machine that took them (for the automated audit, in the folder for the head commit that the audit configuration names).
