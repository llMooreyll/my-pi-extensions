import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { imagesOf, type SessionTurn } from "./turns.js";

const EDITOR_COMMAND = "nvim";
const POPUP_SIZE = "90%";

const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
};

// Pi stores Responses phase metadata in TextSignatureV1. Other providers' signatures are opaque.
function textPhase(signature?: string): "commentary" | "final_answer" | undefined {
	if (typeof signature !== "string" || !signature.startsWith("{")) return undefined;
	try {
		const value = JSON.parse(signature);
		if (value?.v !== 1 || typeof value.id !== "string") return undefined;
		return value.phase === "commentary" || value.phase === "final_answer" ? value.phase : undefined;
	} catch {
		return undefined;
	}
}

function finalReply(turn: SessionTurn): string {
	let lastReason: string | undefined;
	// Extension wake-ups can finish several assistant steps for one user prompt.
	for (let i = turn.entries.length - 1; i >= 0; i--) {
		const entry = turn.entries[i]!;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const { content, stopReason } = entry.message;
		lastReason ??= stopReason;
		if (stopReason !== "stop" && stopReason !== "length") continue;
		if (content.some((block) => block.type === "toolCall")) continue;

		const blocks = content
			.filter((block) => block.type === "text")
			.map((block) => ({ text: block.text, phase: textPhase(block.textSignature) }));
		const tagged = blocks.some((block) => block.phase !== undefined);
		const answer = blocks
			.filter((block) => !tagged || block.phase === "final_answer")
			.map((block) => block.text)
			.join("\n");
		if (!answer.trim()) continue;
		return stopReason === "length" ? `${answer}\n\n_Reply truncated._` : answer;
	}
	if (lastReason === "aborted") return "_Reply interrupted._";
	if (lastReason === "error") return "_Reply failed._";
	if (lastReason === "length") return "_Reply truncated._";
	return "_No final reply yet._";
}

/**
 * Writes one turn as Markdown next to its images, so an editor with image support
 * (snacks.image in the user's nvim) renders text, formulas, diagrams and images together.
 */
export function writeTurnMarkdown(turn: SessionTurn, sessionId: string): string {
	const directory = join(tmpdir(), "pi-session-view", sessionId.replace(/[^\w.-]/g, "_"));
	mkdirSync(directory, { recursive: true });

	const lines: string[] = [`# Turn ${turn.number}`, ""];
	const meta = [
		turn.startedAt !== undefined ? new Date(turn.startedAt).toLocaleString() : undefined,
		turn.model,
		turn.outputTokens > 0 ? `${turn.outputTokens} output tokens` : undefined,
	].filter(Boolean);
	if (meta.length > 0) lines.push(`> ${meta.join(" · ")}`, "");
	lines.push("## Prompt", "", turn.prompt || "_(no text)_", "");
	const prompt = turn.entries[0];
	if (prompt?.type === "message" && prompt.message.role === "user") {
		imagesOf(prompt.message.content).forEach((image, index) => {
			const extension = IMAGE_EXTENSIONS[image.mimeType] ?? "png";
			const file = join(directory, `turn-${turn.number}-${index + 1}.${extension}`);
			writeFileSync(file, Buffer.from(image.data, "base64"));
			lines.push(`![image ${index + 1}](${file})`, "");
		});
	}
	lines.push("## Response", "", finalReply(turn));

	const file = join(directory, `turn-${turn.number}.md`);
	writeFileSync(file, `${lines.join("\n").trimEnd()}\n`, "utf8");
	return file;
}

/** Opens the turn in nvim: a tmux popup when inside tmux, otherwise by suspending the TUI. */
export async function openTurnInNvim(ctx: ExtensionContext, turn: SessionTurn): Promise<void> {
	let file: string;
	try {
		file = writeTurnMarkdown(turn, ctx.sessionManager.getSessionId());
	} catch (error) {
		ctx.ui.notify(`Could not write turn ${turn.number}: ${errorText(error)}`, "error");
		return;
	}

	if (process.env.TMUX) {
		const args = ["display-popup", "-E", "-w", POPUP_SIZE, "-h", POPUP_SIZE, "-d", ctx.cwd, "-T", ` Turn ${turn.number} `];
		// Target pi's own pane so the popup opens on the client showing this session.
		if (process.env.TMUX_PANE) args.push("-t", process.env.TMUX_PANE);
		args.push(EDITOR_COMMAND, file);
		// Asynchronous: pi keeps rendering while the popup is open.
		execFile("tmux", args, (error) => {
			if (!error) return;
			try {
				ctx.ui.notify(`tmux popup failed: ${errorText(error)}`, "error");
			} catch {
				// The session that requested the popup may already be gone.
			}
		});
		return;
	}

	if (ctx.mode !== "tui") {
		ctx.ui.notify(`Wrote ${file}`, "info");
		return;
	}
	await ctx.ui.custom<void>((tui, _theme, _keybindings, done) => {
		tui.stop();
		const result = spawnSync(EDITOR_COMMAND, [file], { stdio: "inherit", cwd: ctx.cwd });
		tui.start();
		tui.requestRender(true);
		if (result.error) ctx.ui.notify(`Could not start ${EDITOR_COMMAND}: ${result.error.message}`, "error");
		done(undefined);
		return { render: () => [], invalidate: () => {} };
	});
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
