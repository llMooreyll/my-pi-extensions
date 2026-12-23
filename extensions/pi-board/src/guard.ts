import { join } from "node:path";
import { BOARD_DIR, allIssues, canonicalId, markdownAnchors, parseBoard } from "./shared/parse.ts";
import type { BoardFile, BoardIssue } from "./shared/types.ts";
import { fileExists, headBoardFiles, linkHintContext, readBoardDir, readText } from "./project.ts";

/** Plan writes that passed preflight but have not finished executing. */
export type PendingPlanWrites = Map<string, { abs: string; repoPath: string; content: string }>;

function toBoardFiles(files: Map<string, string>): BoardFile[] {
	return [...files].map(([path, content]) => ({ path, content: stripBom(content) }));
}

function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Identity of an issue across edits: line numbers are deliberately not part of it. */
function issueKey(i: BoardIssue): string {
	return `${i.file}|${i.rule ?? ""}|${i.id ?? ""}|${i.message}`;
}

/** Count repeated diagnostics separately without treating line shifts as new errors. */
function newIssues(before: BoardIssue[], after: BoardIssue[]): BoardIssue[] {
	const remaining = new Map<string, number>();
	for (const issue of before) {
		const key = issueKey(issue);
		remaining.set(key, (remaining.get(key) ?? 0) + 1);
	}
	return after.filter((issue) => {
		const key = issueKey(issue);
		const count = remaining.get(key) ?? 0;
		if (!count) return true;
		remaining.set(key, count - 1);
		return false;
	});
}

function formatIssue(i: BoardIssue): string {
	const where = i.line > 0 ? `${i.file}:${i.line}` : i.file;
	const message = i.id && i.message.startsWith(`${i.id}: `) ? i.message.slice(i.id.length + 2) : i.message;
	return `- ${where}${i.id ? ` [${i.id}]` : ""} ${message}`;
}

/**
 * Applies write/edit input to `base` in memory. A string is the new content, an object carries the rejection reason,
 * undefined means the file is missing and the built-in edit will report that itself.
 */
export function projectContent(
	toolName: "write" | "edit",
	input: Record<string, unknown>,
	base: string | undefined,
): string | { error: string } | undefined {
	if (toolName === "write") {
		return typeof input.content === "string" ? input.content : { error: "write needs a string `content`." };
	}
	if (base === undefined) return undefined;
	const edits = input.edits;
	if (!Array.isArray(edits) || edits.length === 0) return { error: "edit needs a non-empty `edits` array." };

	const text = stripBom(base).replace(/\r\n/g, "\n");
	const found: Array<{ index: number; length: number; newText: string }> = [];
	for (let i = 0; i < edits.length; i++) {
		const oldText = typeof edits[i]?.oldText === "string" ? (edits[i].oldText as string).replace(/\r\n/g, "\n") : "";
		const newText = typeof edits[i]?.newText === "string" ? (edits[i].newText as string).replace(/\r\n/g, "\n") : "";
		const index = oldText === "" ? -1 : text.indexOf(oldText);
		if (index < 0 || text.indexOf(oldText, index + 1) >= 0) {
			return {
				error: `pi-board: edits[${i}].oldText must match exactly once. Reread the file and copy the original text verbatim.`,
			};
		}
		found.push({ index, length: oldText.length, newText });
	}
	found.sort((a, b) => a.index - b.index);
	let out = "";
	let pos = 0;
	for (const f of found) {
		if (f.index < pos) {
			return { error: "pi-board: edits overlap; merge nearby changes into one edit." };
		}
		out += text.slice(pos, f.index) + f.newText;
		pos = f.index + f.length;
	}
	return out + text.slice(pos);
}

export interface PlanCheckArgs {
	root: string;
	/** Repo-relative path of the written file. */
	repoPath: string;
	/** Full content after the write. */
	content: string;
	/** Plan files of this call's predecessors that are still executing, overlaid on the disk state. */
	pending: PendingPlanWrites;
}

/** Plan files as the disk (plus in-flight writes) has them; the base state a new write is compared with. */
export function currentPlanFiles(root: string, pending: PendingPlanWrites): Map<string, string> {
	const files = readBoardDir(root);
	for (const p of pending.values()) {
		if (/^docs\/board\/[^/]+\.md$/.test(p.repoPath)) files.set(p.repoPath, p.content);
	}
	return files;
}

/** Only identity changes need to be stopped before a write. */
export function checkPlanWrite(args: PlanCheckArgs): string | undefined {
	if (!/^docs\/board\/[^/]+\.md$/.test(args.repoPath)) return undefined;
	const files = currentPlanFiles(args.root, args.pending);
	const before = parseBoard(toBoardFiles(files));
	files.set(args.repoPath, args.content);
	const after = parseBoard(toBoardFiles(files));

	const problems = newIssues(before.issues, after.issues).filter((issue) => issue.rule === "dup-id");
	for (const entry of before.entries) {
		if (!after.byId.has(canonicalId(entry.id))) {
			problems.push({ file: entry.file, line: 0, id: entry.id, message: "Keep the entry and update its status instead of deleting it." });
		}
	}
	return problems.length ? issueReport("Change not applied", problems) : undefined;
}

function committedIds(root: string): Set<string> {
	return new Set(parseBoard(headBoardFiles(root)).entries.map((e) => e.id));
}

/** The pane and the agent check the same on-disk board, including linked documents. */
export function inspectBoard(root: string, headIds = committedIds(root)) {
	const errors: BoardIssue[] = [];
	const contents = readBoardDir(root, (file) => errors.push({ file, line: 0, rule: "read", message: "Could not read board data." }));
	const files = toBoardFiles(contents);
	const board = parseBoard(files);
	const issues = allIssues(board, {
		headIds,
		...linkHintContext(root),
		fileExists: (path) => contents.has(path) || fileExists(join(root, path)),
		anchorsOf: (path) => {
			if (!path.endsWith(".md")) return undefined;
			const text = contents.get(path) ?? readText(join(root, path));
			return text === undefined ? undefined : markdownAnchors(stripBom(text));
		},
	});
	return { board, files, issues: [...errors, ...issues] };
}

function issueReport(title: string, issues: BoardIssue[]): string {
	const lines = issues.slice(0, 30).map(formatIssue);
	if (issues.length > lines.length) lines.push(`- … and ${issues.length - lines.length} more`);
	return [`[pi-board] ${title}:`, ...lines].join("\n");
}

/** One user request may span many tool batches and several attempts to settle. */
export function startBoardReview(root: string, newlyEnabled: boolean) {
	const headIds = committedIds(root);
	const initial = newlyEnabled ? undefined : inspectBoard(root, headIds);
	// A commit during the request must not erase evidence of a removed entry.
	for (const entry of initial?.board.entries ?? []) headIds.add(entry.id);
	let previousIssues = initial?.issues ?? [];
	let changed = newlyEnabled;
	const attempts = new Set<string>();

	return {
		recordWrite() {
			changed = true;
		},
		check(final: boolean) {
			if (final) {
				for (const id of committedIds(root)) headIds.add(id);
			}
			const { files, issues } = inspectBoard(root, headIds);
			const added = newIssues(previousIssues, issues);
			previousIssues = issues;
			if (!changed && initial) {
				changed = added.length > 0 || files.length !== initial.files.length || files.some((f, i) =>
					f.path !== initial.files[i].path || f.content !== initial.files[i].content);
			}
			if (!final) {
				if (!added.length) return;
				return { content: issueReport("Pending board issues", added), blocked: false };
			}
			// A read-only request does not authorize repairs to pre-existing errors.
			if (!changed || !issues.length) return;
			const signature = JSON.stringify(issues.map(issueKey).sort());
			if (attempts.has(signature)) {
				return { content: issueReport("Board validation blocked", issues), blocked: true };
			}
			attempts.add(signature);
			return { content: issueReport("Resolve these board errors before finishing", issues), blocked: false };
		},
	};
}

const BOARD_PATH_RE = /docs\/board(?:\/|\b)/;
const REDIRECT_RE = /(?:^|[^>=-])\d*>{1,2}\s*(["']?)([^\s"';&|<>]+)\1/g;

/**
 * Text-based approximation of "this command writes to docs/board/" (DESIGN §4.3).
 * Read-only commands such as cat or rg pass.
 */
export function bashWritesBoard(command: string): boolean {
	if (!BOARD_PATH_RE.test(command)) return false;
	let inBoardDir = false;
	for (const raw of command.split(/\n|&&|\|\||;|\|/)) {
		const seg = raw.trim();
		if (seg === "") continue;
		const mentions = BOARD_PATH_RE.test(seg);
		if (/^(cd|pushd)(\s|$)/.test(seg)) {
			inBoardDir = mentions;
			continue;
		}
		if (!mentions && !inBoardDir) continue;

		const cleaned = seg.replace(/\d*>&\d+/g, "").replace(/&>\s*\S+/g, "");
		for (const m of cleaned.matchAll(REDIRECT_RE)) {
			const target = m[2];
			if (target === "/dev/null") continue;
			if (BOARD_PATH_RE.test(target) || (inBoardDir && !target.startsWith("/"))) return true;
		}
		if (/(^|\s)tee(\s|$)/.test(seg)) return true;
		if (/(^|\s)sed\s(?:[^|]*\s)?(-[A-Za-z]*i\b|--in-place)/.test(seg)) return true;
		if (/(^|\s)perl\s(?:[^|]*\s)?-[A-Za-z]*i/.test(seg)) return true;
		if (/(^|\s)(mv|rm|truncate)(\s|$)/.test(seg)) return true;
		if (/(^|\s)git\s(?:-\S+\s+)*(checkout|restore)(\s|$)/.test(seg)) return true;
		if (/(^|\s)g?awk\s(?:[^|]*\s)?-i\s*inplace/.test(seg)) return true;
		if (/(^|\s)dd\s(?:[^|]*\s)?of=/.test(seg)) return true;
		if (/(^|\s)cp(\s|$)/.test(seg)) {
			const args = seg.split(/\s+/).filter((t) => !t.startsWith("-"));
			const last = args[args.length - 1] ?? "";
			if (BOARD_PATH_RE.test(last) || inBoardDir) return true;
		}
	}
	return false;
}

export const MEMBER_BOARD_REASON = `pi-board: Only the lead may change ${BOARD_DIR}/. Report the needed changes to the lead.`;
