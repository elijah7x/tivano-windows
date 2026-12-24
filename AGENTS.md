# Tivano Windows: rules for contributors and coding agents

Tivano Windows is an independent derivative of Tivano for macOS, currently implemented with Electron + React + TypeScript. These rules apply to human contributors and coding agents alike.

## Stack and architecture

- The current stack is Electron + React + TypeScript. It is the present choice, not a permanent requirement: the Windows maintainers may change it by the rules in [CONTRIBUTING.md](CONTRIBUTING.md#changing-the-stack-or-architecture). An agent must not change the stack on its own; it needs a maintainer's decision record first.
- Implementation boundaries are in [docs/architecture.md](docs/architecture.md).
- System behavior (windows, paths, shortcuts, processes, credentials) may be adapted to Windows. Features and product style target parity with the macOS baseline below.

## Parity target and reference source

- The target is **Tivano for macOS v3.5.1**, commit `3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b`, recorded in [docs/source-baseline.json](docs/source-baseline.json). Do not substitute main, dev or another tag. v3.4.0, v3.2.2, v3.2.1, v3.0.26, v3.0.0, v2.5.7, v2.2.34 and v2.0.0 are historical baselines.
- The reference source is read-only. Fetch it from the GitHub tag `v3.5.1` ([release](https://github.com/elijah7x/tivano/releases/tag/v3.5.1)). Do not develop inside it or run its scripts.
- Parity is judged screen by screen: layout, sizes, spacing, colors, wording, controls and states, as well as behavior. How a screen looks is never `n/a`. Only things that cannot exist on Windows are (for example the Dock, Sparkle or Keychain specifics), and the Windows counterpart is named.

## Porting from the Mac source

- **Translate, do not reinvent.** Whatever exists in the Mac source (a screen, view, animation, drawing, parser, state machine or string) is ported by translating its Swift files into TypeScript and React. Keep the structure, names, constants, sizes, colors, timings, wording and edge cases, and change only what the platform forces: SwiftUI and AppKit become React, DOM, CSS or canvas, and macOS services become their Windows counterparts. Read the Swift files before writing code, and never design a screen from an issue's text or a picture when its source exists.
- When the Swift code at the target tag and an issue disagree, the Swift code wins; say so in the pull request.
- Name the Swift files and the tag at the top of every ported file and in the pull request; `src/renderer/weather/` is a worked example. Size a pull request by the Swift files it ports, not by a line count: a faithful port may exceed the usual size warning, and the pull request says why.
- The Mac app is published under the same license as this project (AGPL v3.0 with the attribution terms in `LICENSE`), so translated code stays under `LICENSE` with the usual header. Do not commit Swift files or a copy of the Mac Swift source tree. The Droppy names, logo and icon are not licensed (`TRADEMARK.md`), Apple's SF fonts and SF Symbols may not ship on Windows, and the Mac app's own icons and other brand assets need the product owner's sign-off. Check the license of any other image, font or sound before adding it.
- **Icon and brand asset foundation:** `lucide-react` (ISC, recorded in `THIRD_PARTY_NOTICES.md`) is pre-installed for general UI icons standing in for Apple SF Symbols. Tivano and Hushwood own brand marks, hand-drawn Creation icons, and provider/MCP identification marks imported from `v3.5.1` with product-owner sign-off live in `src/renderer/assets/` and are exposed through `src/renderer/components/BrandIcons.tsx` (`ProviderIcon`, `McpIcon`, `TivanoAppIcon`, `AppIconChoiceImage`, `UpdateCategoryIcon`, `HushwoodAsset`, `FamilyTotemIcon`, `HydraBrandMark`, `ChimeraBrandMark`, `HydraHeadAvatar`, `UiBrandMark`, `CodeHostMark`, `CreationIcon`). Prefer those shared primitives over placeholder letters, blank colored squares, or ad hoc SVG stubs.
- **Shared Tivano Code runtime (`runtime/tivano-code`) exception:** unlike Swift files, `runtime/tivano-code/` in macOS `v3.5.1` is a TypeScript sidecar under the same AGPL v3.0 license built on Pi (`@earendil-works/pi-coding-agent` `1.10.0`, contract in `docs/architecture/tivano-code-runtime.md`). Tivano Windows shares `runtime/tivano-code/src/` directly rather than maintaining a separate agent loop: preserve its wire protocol v1 contract, isolation rules, and license headers, and add only minimal Node-compatible shims for the Bun-specific calls (`Bun.hash.xxHash32`, `Bun.Glob`, and `codemode` QuickJS WASI wasm path resolution) so the runtime executes on Electron's bundled Node runtime (without shipping a separate Bun binary). The pinned upstream runtime dependencies are pre-installed in `package.json` / `package-lock.json` and listed in `THIRD_PARTY_NOTICES.md`.
- Check a port against its source with the visual check below. For drawing code a maintainer can also render fixed states from the Swift code and compare pixels, as was done for the weather window.

## Visual check

- **Fast-Ship porting mode (active since 2026-12-16):** per-PR desktop visual captures with [scripts/visual](scripts/visual/README.md) are **optional** during rapid Swift→React/TS porting. Focus each PR on faithful functional/structural porting against `v3.5.1` sources plus passing build, typecheck, unit, and e2e checks; full visual comparison and polish run at major milestones.
- When captures ARE taken, keep pictures outside the repository and note any notable remaining differences under `Visual check` in the PR body.

## Verification reporting

- Report these five categories separately: **synthetic replay**, **real Windows**, **real provider**, **desktop interaction**, **install/update**.
- Anything not executed is reported as `NOT RUN`. One category never substitutes for another: a macOS run, a `path.win32` assertion or a mock-provider run is not Windows or real-provider evidence.
- An agent's own test run is not Windows maintainer acceptance. Label such results "agent self-tested" until a Windows maintainer has reviewed them.

## Evidence and data

- Keep screenshots, session transcripts and other evidence outside the repository.
- Do not use real credentials or production data in code, tests, fixtures or logs. Use synthetic data.

## License and attribution

- Keep `LICENSE`, `THIRD_PARTY_NOTICES.md` and `TRADEMARK.md`, and comply with the AGPL and the attribution obligations they impose.
- Mark this project clearly as a modified derivative version, with the modification date. Do not imply endorsement by the original authors.
- Keep the attribution `Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app` in the About screen (or an equally visible place), in the README and in source-file copyright notices.
- Keeping third-party notices does not mean the listed components are included. Check the license of every dependency, image, font and brand asset individually before introducing it.

## Repositories

Agents work only in this repository. Never create GitHub repositories, gists, forks, releases or Pages sites, and never push elsewhere. Keep evidence such as screenshots local and describe it in the pull request in words.
