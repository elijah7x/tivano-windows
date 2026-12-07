# Tivano Windows: rules for contributors and coding agents

Tivano Windows is an independent derivative of Tivano for macOS, currently implemented with Electron + React + TypeScript. These rules apply to human contributors and coding agents alike.

## Stack and architecture

- The current stack is Electron + React + TypeScript. It is the present choice, not a permanent requirement: the Windows maintainers may change it by the rules in [CONTRIBUTING.md](CONTRIBUTING.md#changing-the-stack-or-architecture). An agent must not change the stack on its own; it needs a maintainer's decision record first.
- Implementation boundaries are in [docs/architecture.md](docs/architecture.md).
- System behavior (windows, paths, shortcuts, processes, credentials) may be adapted to Windows. Features and product style target parity with the macOS baseline below.

## Parity target and reference source

- The target is **Tivano for macOS v3.2.2**, commit `7e5e17bdc440ac8c472460ab5e3b37bdb37d4660`, recorded in [docs/source-baseline.json](docs/source-baseline.json). Do not substitute main, dev or another tag. v3.2.1, v3.0.26, v3.0.0, v2.5.7, v2.2.34 and v2.0.0 are historical baselines.
- The reference source is read-only. Fetch it from the GitHub tag `v3.2.2` ([release](https://github.com/elijah7x/tivano/releases/tag/v3.2.2)). Do not develop inside it or run its scripts.
- Parity is judged screen by screen: layout, sizes, spacing, colors, wording, controls and states, as well as behavior. How a screen looks is never `n/a`. Only things that cannot exist on Windows are (for example the Dock, Sparkle or Keychain specifics), and the Windows counterpart is named.

## Porting from the Mac source

- **Translate, do not reinvent.** Whatever exists in the Mac source (a screen, view, animation, drawing, parser, state machine or string) is ported by translating its Swift files into TypeScript and React. Keep the structure, names, constants, sizes, colors, timings, wording and edge cases, and change only what the platform forces: SwiftUI and AppKit become React, DOM, CSS or canvas, and macOS services become their Windows counterparts. Read the Swift files before writing code, and never design a screen from an issue's text or a picture when its source exists.
- When the Swift code at the target tag and an issue disagree, the Swift code wins; say so in the pull request.
- Name the Swift files and the tag at the top of every ported file and in the pull request; `src/renderer/weather/` is a worked example. Size a pull request by the Swift files it ports, not by a line count: a faithful port may exceed the usual size warning, and the pull request says why.
- The Mac app is published under the same license as this project (AGPL v3.0 with the attribution terms in `LICENSE`), so translated code stays under `LICENSE` with the usual header. Do not commit Swift files or a copy of the Mac source tree. The Droppy names, logo and icon are not licensed (`TRADEMARK.md`), Apple's SF fonts and SF Symbols may not ship on Windows, and the Mac app's own icons and other brand assets need the product owner's sign-off. Check the license of any other image, font or sound before adding it.
- Check a port against its source with the visual check below. For drawing code a maintainer can also render fixed states from the Swift code and compare pixels, as was done for the weather window.

## Visual check

- A change to anything a user can see is checked on a real Windows desktop with [scripts/visual](scripts/visual/README.md): capture the scenes it touches before and after the change, in light and dark, and compare each capture with the macOS v3.2.2 capture of the same state. The captures include the window frame because they are taken from the screen, not from the page.
- The pull request has a `Visual check` section that names the scenes and lists, in words, every difference from macOS v3.2.2 that remains. Passing tests do not replace this check. Pictures stay outside the repository.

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
