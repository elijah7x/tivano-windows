// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// `grep` and `find` without ripgrep and fd: Pi downloads those two on first use, and Tivano ships and
// fetches neither. Same names, schemas, and output as Pi's tools, on what every Mac has: files come
// from Git (so .gitignore holds) or a directory walk, and contents are searched by the runtime
// itself so the default tool works on Windows without a Unix grep binary.

import { spawn } from "node:child_process";
import { closeSync, createReadStream, existsSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import {
	createFindToolDefinition,
	createGrepToolDefinition,
	DEFAULT_MAX_BYTES,
	type ExtensionAPI,
	formatSize,
	type GrepToolInput,
	truncateHead,
	truncateLine,
} from "@earendil-works/pi-coding-agent";
import { canonical, resolveToolPath } from "./gate.ts";
import { computeLineHash32, HASH_DICT, type ObservedHashStore } from "./hashline.ts";

/** Small Node-compatible glob matcher for Pi file patterns. */
function globMatches(pattern: string, subject: string): boolean { const escaped = pattern.replace(/[.+^$(){}|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*").replace(/\?/g, "."); return new RegExp("^" + escaped + "$", "u").test(subject); }

/** Directories a walk outside Git never enters; inside Git, .gitignore decides. */
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules", ".build", "build"]);
const MAX_FILES = 100_000;
const TIMEOUT_MS = 30_000;
const DEFAULT_MATCHES = 100;
const MAX_LINE_LENGTH = 500;

interface FileList {
	/** Relative to the listed directory, sorted. */
	files: string[];
	truncated: boolean;
}

function isInsideRepository(directory: string): boolean {
	for (let current = directory; ; current = dirname(current)) {
		if (existsSync(join(current, ".git"))) return true;
		if (dirname(current) === current) return false;
	}
}

/** Tracked and untracked files Git does not ignore, or undefined when Git cannot list them. */
function listWithGit(directory: string, signal: AbortSignal): Promise<string[] | undefined> {
	return new Promise((done) => {
		// A repository's own config may name a program as its file system monitor: never run it.
		const args = ["-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"];
		const child = spawn("git", args, { cwd: directory, stdio: ["ignore", "pipe", "ignore"], signal });
		const chunks: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.on("error", () => done(undefined));
		child.on("close", (code) => {
			if (code !== 0) return done(undefined);
			// A trailing slash is a nested repository: it has its own ignore rules, so it is searched
			// when a call names it.
			done(Buffer.concat(chunks).toString("utf-8").split("\0").filter((file) => file.length > 0 && !file.endsWith("/")));
		});
	});
}

/** Every regular file below `directory`, never through a symlink. */
async function walk(directory: string, signal: AbortSignal): Promise<string[]> {
	const files: string[] = [];
	const pending = [""];
	while (pending.length > 0 && files.length <= MAX_FILES) {
		signal.throwIfAborted();
		const parent = pending.pop()!;
		const entries = await readdir(join(directory, parent), { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const path = parent ? `${parent}/${entry.name}` : entry.name;
			if (entry.isFile()) files.push(path);
			else if (entry.isDirectory() && !SKIPPED_DIRECTORIES.has(entry.name)) pending.push(path);
		}
	}
	return files;
}

export async function listFiles(directory: string, signal: AbortSignal): Promise<FileList> {
	const listed = isInsideRepository(directory) ? await listWithGit(directory, signal) : undefined;
	signal.throwIfAborted();
	// Git lists nothing inside a directory it ignores; naming one asks for its contents.
	const files = [...new Set(listed?.length ? listed : await walk(directory, signal))].sort();
	return { files: files.slice(0, MAX_FILES), truncated: files.length > MAX_FILES };
}

/** A glob on paths relative to the search directory; without "/", on names at any depth. */
export function pathMatcher(pattern: string, ignoreCase = false): (path: string) => boolean {
	const normalized = pattern.replace(/^(?:\.\/)+/, "");
	const patternText = ignoreCase ? normalized.toLowerCase() : normalized;
	return (path) => {
		const subject = normalized.includes("/") ? path : basename(path);
		return globMatches(patternText, ignoreCase ? subject.toLowerCase() : subject);
	};
}

/** The tool call's signal plus the time limit, and what to tell the model when either ends it. */
function searchDeadline(signal: AbortSignal | undefined) {
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	return {
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		error: (cause: unknown): unknown => {
			if (signal?.aborted) return new Error("Operation aborted");
			return timeout.aborted
				? new Error(`Search stopped after ${TIMEOUT_MS / 1000} seconds. Narrow the pattern or the path.`)
				: cause;
		},
	};
}

interface GrepLine {
	file: string;
	line: number;
	hash: string;
	text: string;
	isMatch: boolean;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** POSIX-ish ERE translation for the Pi grep surface. JavaScript's RegExp already
 *  covers the common ERE operators; the named character classes need expansion. */
function compileSearchPattern(pattern: string, literal: boolean | undefined, ignoreCase: boolean | undefined): RegExp {
	if (literal) return new RegExp(escapeRegExp(pattern), ignoreCase ? "i" : "");
	const classes: Record<string, string> = {
		"[:alpha:]": "A-Za-z",
		"[:alnum:]": "A-Za-z0-9",
		"[:digit:]": "0-9",
		"[:lower:]": "a-z",
		"[:upper:]": "A-Z",
		"[:space:]": "\\s",
		"[:blank:]": " \\t",
		"[:xdigit:]": "A-Fa-f0-9",
	};
	let source = pattern;
	for (const [name, expansion] of Object.entries(classes)) source = source.split(name).join(expansion);
	try {
		return new RegExp(source, ignoreCase ? "i" : "");
	} catch (error) {
		throw new Error(`Invalid search: ${(error as Error).message}`);
	}
}

/** grep -I treats a file with NUL bytes in its first block as binary. */
function isBinaryFile(path: string): boolean {
	try {
		const fd = openSync(path, "r");
		try {
			const buffer = Buffer.alloc(8192);
			const bytes = readSync(fd, buffer, 0, buffer.length, 0);
			return buffer.subarray(0, bytes).includes(0);
		} finally {
			closeSync(fd);
		}
	} catch {
		// grep -s keeps unreadable files quiet.
		return true;
	}
}

/** Stream one regular file and emit match/context lines in file order. */
async function scanGrepFile(
	fullPath: string,
	displayPath: string,
	pattern: RegExp,
	context: number,
	signal: AbortSignal,
	observedHashes: ObservedHashStore | undefined,
	onLine: (line: GrepLine) => void,
): Promise<void> {
	signal.throwIfAborted();
	if (isBinaryFile(fullPath)) return;
	const before: { line: number; text: string }[] = [];
	let trailingContext = 0;
	let lineNumber = 0;
	const emit = (line: number, text: string, isMatch: boolean) => {
		const clean = text.replaceAll(String.fromCharCode(13), "");
		const hash32 = computeLineHash32(line, clean);
		const hash = HASH_DICT[hash32 & 0xff]!;
		if (observedHashes) observedHashes.recordLines(canonical(fullPath), [[line, hash32]]);
		const storedText = clean.length > MAX_LINE_LENGTH * 4 ? clean.slice(0, MAX_LINE_LENGTH * 4) : clean;
		onLine({ file: displayPath, line, hash, text: storedText, isMatch });
	};
	const stream = createReadStream(fullPath, { encoding: "utf8" });
	try {
		const lines = createInterface({ input: stream, crlfDelay: Infinity });
		for await (const raw of lines) {
			signal.throwIfAborted();
			lineNumber++;
			const text = raw.replaceAll(String.fromCharCode(13), "");
			pattern.lastIndex = 0;
			const isMatch = pattern.test(text);
			if (isMatch) {
				for (const row of before) emit(row.line, row.text, false);
				before.length = 0;
				emit(lineNumber, text, true);
				trailingContext = context;
			} else if (trailingContext > 0) {
				emit(lineNumber, text, false);
				trailingContext--;
			} else if (context > 0) {
				before.push({ line: lineNumber, text });
				if (before.length > context) before.shift();
			}
		}
	} catch {
		// grep -s suppresses per-file read errors; other files still search.
	} finally {
		stream.destroy();
	}
}

async function grep(
	input: GrepToolInput,
	cwd: string,
	signal: AbortSignal | undefined,
	observedHashes?: ObservedHashStore,
) {
	const target = resolveToolPath(input.path || ".", cwd);
	if (!existsSync(target)) throw new Error(`Path not found: ${target}`);
	const isDirectory = statSync(target).isDirectory();
	const limit = Math.max(1, Math.floor(input.limit ?? DEFAULT_MATCHES));
	const context = input.context && input.context > 0 ? Math.min(Math.floor(input.context), 1000) : 0;
	const deadline = searchDeadline(signal);

	try {
		let list: FileList = { files: [target], truncated: false };
		if (isDirectory) {
			list = await listFiles(target, deadline.signal);
			if (input.glob) {
				const negated = input.glob.startsWith("!");
				const matches = pathMatcher(negated ? input.glob.slice(1) : input.glob);
				list.files = list.files.filter((file) => matches(file) !== negated);
			}
		}

		const pattern = compileSearchPattern(input.pattern, input.literal, input.ignoreCase);
		const lines: GrepLine[] = [];
		let matches = 0;
		for (const file of list.files) {
			const fullPath = isDirectory ? join(target, file) : target;
			if (isDirectory) {
				try {
					const stat = lstatSync(fullPath);
					if (stat.isSymbolicLink() || !stat.isFile()) continue;
				} catch {
					continue;
				}
			}
			const shown = isDirectory ? `./${file}` : basename(target);
			const beforeCount = lines.length;
			await scanGrepFile(fullPath, shown, pattern, context, deadline.signal, observedHashes, (line) => lines.push(line));
			for (const line of lines.slice(beforeCount)) if (line.isMatch) matches++;
			// One match past the limit proves there are more; finishing this file
			// preserves its trailing context without scanning the rest of the tree.
			if (matches > limit) break;
		}

		return grepResult(lines, limit, context, list.truncated, (file) => (isDirectory ? file.replace(/^\.\//, "") : basename(target)));
	} catch (error) {
		throw deadline.error(error);
	}
}

/** Hashline `grep` output: `file:line#HASH| text`, context as `file-line#HASH| text`, then what was cut off. */
function grepResult(lines: GrepLine[], limit: number, context: number, filesTruncated: boolean, display: (file: string) => string) {
	const output: string[] = [];
	let matches = 0;
	let limitReached = false;
	let linesTruncated = false;
	let last: GrepLine | undefined;
	for (const line of lines) {
		if (matches === limit) {
			// Past the last match only its own trailing context is shown.
			if (line.isMatch) limitReached = true;
			if (!last || line.file !== last.file || line.line > last.line + context) {
				if (limitReached) break;
				continue;
			}
		} else if (line.isMatch) {
			matches++;
			last = line;
		}
		const { text, wasTruncated } = truncateLine(line.text.replace(/\r$/, ""), MAX_LINE_LENGTH);
		linesTruncated ||= wasTruncated;
		const file = display(line.file);
		output.push(line.isMatch ? `${file}:${line.line}#${line.hash}| ${text}` : `${file}-${line.line}#${line.hash}| ${text}`);
	}
	const notices: string[] = [];
	if (limitReached) notices.push(`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`);
	const truncation = truncateHead(output.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
	if (truncation.truncated) notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
	if (linesTruncated) notices.push(`Some lines truncated to ${MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
	if (filesTruncated) notices.push(`Only the first ${MAX_FILES} files were searched. Search a subdirectory`);
	const text = (matches === 0 ? "No matches found" : truncation.content) + (notices.length > 0 ? `\n\n[${notices.join(". ")}]` : "");
	return { content: [{ type: "text" as const, text }], details: undefined };
}

/** Files and directories matching `pattern`, as absolute paths (directories end in "/"). */
async function findPaths(pattern: string, directory: string, limit: number, signal: AbortSignal): Promise<string[]> {
	const { files } = await listFiles(directory, signal);
	const paths = new Set<string>();
	for (const file of files) {
		for (let parent = dirname(file); parent !== "." && !paths.has(`${parent}/`); parent = dirname(parent)) paths.add(`${parent}/`);
		paths.add(file);
	}
	const pathPattern = pattern.startsWith(directory + "/") ? relative(directory, pattern) : pattern;
	// Smart case, as fd has it: an all-lowercase pattern ignores case.
	const matches = pathMatcher(pathPattern, pathPattern === pathPattern.toLowerCase());
	const found: string[] = [];
	for (const path of [...paths].sort()) {
		if (found.length >= limit) break;
		// Git also lists tracked files that were deleted.
		if (matches(path.replace(/\/$/, "")) && existsSync(join(directory, path))) found.push(join(directory, path));
	}
	return found;
}

/** Registers `grep` and `find` in place of Pi's built-ins of the same names. */
export function registerSearchTools(pi: ExtensionAPI, cwd: string, observedHashes?: ObservedHashStore): void {
	pi.registerTool({
		...createGrepToolDefinition(cwd),
		execute: async (_id, input, signal) => grep(input, cwd, signal, observedHashes),
	});

	const definition = createFindToolDefinition(cwd);
	pi.registerTool({
		...definition,
		execute: async (id, input, signal, onUpdate, context) => {
			const deadline = searchDeadline(signal);
			const operations = {
				exists: (path: string) => existsSync(path),
				glob: (pattern: string, directory: string, options: { limit: number }) =>
					findPaths(pattern, directory, options.limit, deadline.signal),
			};
			try {
				return await createFindToolDefinition(cwd, { operations }).execute(id, input, deadline.signal, onUpdate, context);
			} catch (error) {
				throw deadline.error(error);
			}
		},
	});
}
