// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// ACP vendor launch behavior separated from the shared session, following
// Tivano for macOS v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ACPSession.swift (launchArguments)
//   Tivano/Services/Providers/ACPSession+<Vendor>.swift
//   Tivano/Core/Support/ShellReadOnlyApproval.swift

import type { InteractionMode, ProviderKind, RuntimeMode } from "../shared/types";

/** Frozen ProviderKind.displayName for the ACP vendors this shared layer can name. */
export function acpProviderDisplayName(provider: ProviderKind): string {
  switch (provider) {
    case "codex": return "Codex";
    case "claude": return "Claude Code";
    case "opencode": return "OpenCode";
    case "grok": return "Grok Build";
    case "tivanoCode": return "Tivano Code";
    case "devin": return "Devin";
    case "antigravity": return "Antigravity";
    case "copilot": return "Copilot";
    case "commandcode": return "Command Code";
    case "pi": return "Pi";
    case "omp": return "omp";
    case "kimi": return "Kimi Code";
    case "dsh": return "DeepSeek Harness";
    case "minimaxCode": return "MiniMax Code";
    case "zcode": return "ZCode";
    default: return provider;
  }
}

/** Frozen ProviderKind.agentName: the program running the tool loop, used in
 *  user-facing capability errors rather than the raw provider id. */
export function acpProviderAgentName(provider: ProviderKind): string {
  switch (provider) {
    case "codex": return "Codex CLI";
    case "claude": return "Claude Code CLI";
    case "opencode": return "OpenCode CLI";
    case "grok": return "Grok Build CLI";
    case "tivanoCode": return "Tivano Code";
    case "devin": return "Devin CLI";
    case "antigravity": return "Antigravity CLI";
    case "copilot": return "Copilot CLI";
    case "commandcode": return "Command Code CLI";
    case "pi": return "Pi CLI";
    case "omp": return "omp CLI";
    case "kimi": return "Kimi Code CLI";
    case "dsh": return "dsh CLI";
    case "minimaxCode": return "MiniMax Code CLI";
    case "zcode": return "ZCode CLI";
    default: return provider;
  }
}

export interface AcpLaunchInput {
  provider: ProviderKind;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
  workingDirectory: string;
  additionalDirectories: readonly string[];
  deniesShell: boolean;
}

/** Provider-specific process arguments. OpenCode and the independent ACP
 *  CLIs default to the plain `acp` subcommand; vendors with CLI-level mode
 *  flags keep those branches here rather than inside the shared session. */
export function acpLaunchArguments(input: AcpLaunchInput): string[] {
  switch (input.provider) {
    case "devin":
      switch (input.runtimeMode) {
        case "supervised": return ["--permission-mode", "auto", "acp"];
        case "autoAcceptEdits":
          return input.deniesShell
            ? ["--permission-mode", "auto", "acp"]
            : ["--permission-mode", "accept-edits", "acp"];
        case "auto": return ["--permission-mode", "smart", "acp"];
        case "fullAccess": return ["--permission-mode", "dangerous", "acp"];
      }
      break;
    case "grok": {
      const dirs: string[] = [];
      const seen = new Set([input.workingDirectory]);
      for (const directory of input.additionalDirectories) {
        if (!directory || seen.has(directory)) continue;
        seen.add(directory);
        dirs.push("--add-dir", directory);
      }
      switch (input.runtimeMode) {
        case "supervised": return ["--permission-mode", "default", ...dirs, "agent", "stdio"];
        case "autoAcceptEdits":
          return [
            ...(input.deniesShell ? ["--permission-mode", "default"] : ["--permission-mode", "acceptEdits"]),
            ...dirs,
            "agent",
            "stdio",
          ];
        case "auto": return ["--permission-mode", "auto", ...dirs, "agent", "stdio"];
        case "fullAccess": return [...dirs, "agent", "--always-approve", "stdio"];
      }
      break;
    }
    case "dsh":
      return ["--profile", "acp"];
    case "antigravity": {
      const args = ["acp", "--add-dir", input.workingDirectory];
      const seen = new Set([input.workingDirectory]);
      for (const directory of input.additionalDirectories) {
        if (!directory || seen.has(directory)) continue;
        seen.add(directory);
        args.push("--add-dir", directory);
      }
      if (input.runtimeMode === "fullAccess") args.push("--dangerously-skip-permissions");
      return args;
    }
    default:
      return ["acp"];
  }
  return ["acp"];
}

interface ShellWord {
  text: string;
  /** An unquoted glob/brace character may expand into a flag-shaped file name. */
  expands: boolean;
}

/** Split unquoted command separators and decode shell quoting sufficiently to
 *  know the exact argv words. Returns null for redirection, substitution,
 *  subshells, control characters, unterminated quotes, or anything else whose
 *  outcome cannot be proven. Ported from ShellReadOnlyApproval.simpleCommands. */
function simpleShellCommands(text: string): ShellWord[][] | null {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code < 0x20 && ch !== "\t" && ch !== "\n") || code === 0x7f) return null;
  }
  const chars = Array.from(text);
  const commands: ShellWord[][] = [];
  let words: ShellWord[] = [];
  let word: ShellWord | null = null;
  const append = (ch: string): void => {
    word ??= { text: "", expands: false };
    word.text += ch;
  };
  const endWord = (): void => {
    if (word) words.push(word);
    word = null;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  let index = 0;
  while (index < chars.length) {
    const ch = chars[index++]!;
    if (ch === "'") {
      let close = index;
      while (close < chars.length && chars[close] !== "'") close++;
      if (close >= chars.length) return null;
      word ??= { text: "", expands: false };
      for (; index < close; index++) append(chars[index]!);
      index = close + 1;
      continue;
    }
    if (ch === "\"") {
      word ??= { text: "", expands: false };
      let closed = false;
      while (index < chars.length) {
        const quoted = chars[index++]!;
        if (quoted === "\"") {
          closed = true;
          break;
        }
        if (quoted === "$" || quoted === "`") return null;
        if (quoted === "\\" && index < chars.length && ["$", "`", "\"", "\\", "\n"].includes(chars[index]!)) {
          if (chars[index] !== "\n") append(chars[index]!);
          index++;
        } else {
          append(quoted);
        }
      }
      if (!closed) return null;
      continue;
    }
    if (ch === "\\") {
      if (index >= chars.length) return null;
      if (chars[index] !== "\n") append(chars[index]!);
      index++;
      continue;
    }
    if (["$", "`", "<", ">", "(", ")"].includes(ch)) return null;
    if ([";", "&", "|", "\n"].includes(ch)) {
      endCommand();
      continue;
    }
    if (ch === " " || ch === "\t") {
      endWord();
      continue;
    }
    append(ch);
    if (word && ["*", "?", "[", "]", "{", "}"].includes(ch)) word.expands = true;
  }
  endCommand();
  return commands;
}

const shellReaders = new Set([
  "ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "pwd", "echo", "printf",
  "which", "type", "stat", "du", "df", "ps", "printenv", "whoami", "uname", "basename",
  "dirname", "realpath", "readlink", "column", "cut", "tr", "nl", "diff", "cmp", "jq",
  "od", "md5", "shasum", "cksum", "true", "false", "sleep", "cd", "pushd", "popd",
]);
const gitReaders = new Set([
  "log", "status", "diff", "show", "rev-parse", "rev-list", "ls-files", "ls-tree", "blame",
  "describe", "shortlog", "cat-file", "grep", "whatchanged", "for-each-ref", "count-objects",
  "version",
]);
const gitWritingOptions = ["--output", "--ext-diff", "-O", "--open-files-in-pager"];
const findActions = new Set([
  "-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls",
]);

function gitOnlyReads(args: string[]): boolean {
  let rest = [...args];
  while (rest[0] === "--no-pager") rest = rest.slice(1);
  const subcommand = rest[0];
  if (!subcommand || subcommand.startsWith("-")) return false;
  const options = rest.slice(1);
  if (subcommand === "branch") {
    const listing = new Set(["--show-current", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "-l", "--list"]);
    return options.every((option) => listing.has(option));
  }
  if (subcommand === "remote") return options.every((option) => option === "-v" || option === "--verbose");
  if (!gitReaders.has(subcommand)) return false;
  return !options.some((option) => gitWritingOptions.some((writing) => option.startsWith(writing)));
}

function sedOnlyPrints(args: string[]): boolean {
  if (args.filter((arg) => arg.startsWith("-")).join("\0") !== "-n") return false;
  const script = args.find((arg) => !arg.startsWith("-"));
  return !!script && /^(\d+|\$)(,(\d+|\$))?p$/.test(script);
}

function shellCommandOnlyReads(words: ShellWord[]): boolean {
  const first = words[0];
  if (!first || first.expands || first.text.includes("/") || first.text.includes("\\") || first.text.includes("=")) return false;
  const tool = first.text;
  if (shellReaders.has(tool)) return true;
  if (words.some((word) => word.expands)) return false;
  const args = words.slice(1).map((word) => word.text);
  const flags = args.filter((arg) => arg.startsWith("-"));
  const positionals = args.filter((arg) => !arg.startsWith("-"));
  const shortFlag = (letter: string): boolean =>
    flags.some((flag) => !flag.startsWith("--") && flag.slice(1).includes(letter));
  const longFlag = (prefix: string): boolean => flags.some((flag) => flag.startsWith(prefix));
  switch (tool) {
    case "git": return gitOnlyReads(args);
    case "sed": return sedOnlyPrints(args);
    case "find": return !args.some((arg) => findActions.has(arg));
    case "fd": return !shortFlag("x") && !shortFlag("X") && !longFlag("--exec");
    case "rg": return !longFlag("--pre");
    case "sort": return !shortFlag("o") && !longFlag("--output") && !longFlag("--compress-program");
    case "tree": return !shortFlag("o");
    case "uniq": return positionals.length <= 1;
    case "file": return !shortFlag("C") && !longFlag("--compile");
    case "date": return positionals.every((arg) => arg.startsWith("+"));
    case "hostname": return positionals.length === 0;
    default: return false;
  }
}

/** Whether every simple command in a shell command is a proven reader. This is
 *  used only by providers whose capability opts into automatic read-only shell
 *  approval; unknown verbs, expansion, redirection, substitution and writers
 *  always remain user-approved. Ported from Core/Support/ShellReadOnlyApproval.swift. */
export function shellReadOnlyApprovalAllows(command: string): boolean {
  const text = command.trim();
  if (!text) return false;
  const commands = simpleShellCommands(text);
  return !!commands && commands.length > 0 && commands.every(shellCommandOnlyReads);
}
