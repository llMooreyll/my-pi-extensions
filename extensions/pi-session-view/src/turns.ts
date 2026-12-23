import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

type ReadonlySessionManager = ExtensionContext["sessionManager"];

/** One visible step inside a turn, used for the dot/line glyphs. */
export type TurnStepKind = "tool" | "toolError" | "text" | "answer" | "error" | "notice";

export interface TurnStep {
	kind: TurnStepKind;
	label?: string;
}

export interface ImageBlock {
	data: string;
	mimeType: string;
}

/** A turn starts at a user prompt and runs until the next one. */
export interface SessionTurn {
	/** 1-based position among all user prompts on the current branch, compacted ones included. */
	number: number;
	entryId: string;
	visibility: "visible" | "partial" | "compacted";
	prompt: string;
	/** Whether the prompt has text, which is what Pi needs to render a user message in the transcript. */
	hasPromptText: boolean;
	startedAt?: number;
	endedAt?: number;
	steps: TurnStep[];
	toolCounts: Map<string, number>;
	outputTokens: number;
	model?: string;
	imageCount: number;
	hasError: boolean;
	entries: SessionEntry[];
}

export interface SessionOutline {
	turns: SessionTurn[];
	/** Only turns with a prompt Pi can render and scroll to. */
	visibleTurns: SessionTurn[];
	compactedTurns: number;
}

export function canJump(turn: SessionTurn): boolean {
	return turn.visibility === "visible" && turn.hasPromptText;
}

/** Structural view of the message shapes this module reads; Pi's union is wider. */
interface LooseMessage {
	role: string;
	content?: unknown;
	timestamp?: number;
	usage?: { output?: number };
	stopReason?: string;
	errorMessage?: string;
	provider?: string;
	model?: string;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	command?: string;
}

const SKILL_BLOCK = /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/;

export function messageOf(entry: SessionEntry): LooseMessage | undefined {
	return entry.type === "message" ? (entry.message as unknown as LooseMessage) : undefined;
}

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

export function imagesOf(content: unknown): ImageBlock[] {
	if (!Array.isArray(content)) return [];
	return content.filter(
		(block): block is ImageBlock & { type: "image" } =>
			block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string",
	);
}

/** Replaces an expanded skill block with `/skill:name` so the preview shows what the user typed. */
export function displayPrompt(text: string): string {
	const match = text.match(SKILL_BLOCK);
	if (!match) return text;
	return `/skill:${match[1]}${match[2] ? ` ${match[2].trim()}` : ""}`;
}

/** Group the original branch, not the compacted transcript: a cut can split a turn. */
export function buildOutline(sessionManager: ReadonlySessionManager, previous?: SessionOutline): SessionOutline {
	const branch = sessionManager.getBranch();
	const retained = new Set(sessionManager.buildContextEntries().map((entry) => entry.id));
	// A shared prompt has the same immutable ancestors. Only its own turn may still grow.
	const lastPrompt = previous?.turns.at(-1)?.entryId;
	const start = lastPrompt ? branch.findIndex((entry) => entry.id === lastPrompt) : -1;
	const turns = previous && start >= 0 ? previous.turns.slice(0, -1) : [];
	const toolSteps = new Map<string, TurnStep>();
	let turn: SessionTurn | undefined;

	for (let i = Math.max(0, start); i < branch.length; i++) {
		const entry = branch[i]!;
		if (entry.type === "custom_message") {
			if (!turn || !entry.display) continue;
			turn.steps.push({ kind: "notice", label: entry.customType });
			turn.entries.push(entry);
			turn.imageCount += imagesOf(entry.content).length;
			continue;
		}

		const message = messageOf(entry);
		if (!message || message.role === "system") continue;

		if (message.role === "user") {
			turn = createTurn(turns.length + 1, entry.id, textOf(message.content), message.timestamp);
			turn.imageCount += imagesOf(message.content).length;
			turn.entries.push(entry);
			turns.push(turn);
			continue;
		}

		if (!turn) continue;
		turn.entries.push(entry);
		if (message.timestamp !== undefined) turn.endedAt = message.timestamp;

		switch (message.role) {
			case "assistant":
				addAssistant(turn, message, toolSteps);
				break;
			case "toolResult": {
				turn.imageCount += imagesOf(message.content).length;
				const step = message.toolCallId ? toolSteps.get(message.toolCallId) : undefined;
				if (step && message.isError) step.kind = "toolError";
				break;
			}
			case "bashExecution":
				turn.steps.push({ kind: "tool", label: "!bash" });
				countTool(turn, "!bash");
				break;
			case "custom":
				turn.steps.push({ kind: "notice" });
				break;
		}
	}

	let compactedTurns = 0;
	turns.forEach((item, index) => {
		// Pi retains a suffix, so the last entry tells us whether any of the reply survived.
		const visibility = retained.has(item.entryId) ? "visible"
			: retained.has(item.entries.at(-1)!.id) ? "partial" : "compacted";
		if (visibility === "compacted") compactedTurns++;
		if (item.visibility !== visibility) turns[index] = { ...item, visibility };
	});
	return { turns, visibleTurns: turns.filter(canJump), compactedTurns };
}

function createTurn(number: number, entryId: string, rawPrompt: string, timestamp: number | undefined): SessionTurn {
	const prompt = displayPrompt(rawPrompt).trim();
	return {
		number,
		entryId,
		visibility: "visible",
		prompt,
		hasPromptText: rawPrompt.length > 0,
		startedAt: timestamp,
		endedAt: timestamp,
		steps: [],
		toolCounts: new Map(),
		outputTokens: 0,
		imageCount: 0,
		hasError: false,
		entries: [],
	};
}

function addAssistant(turn: SessionTurn, message: LooseMessage, toolSteps: Map<string, TurnStep>): void {
	const blocks = Array.isArray(message.content) ? message.content : [];
	const hasText = textOf(blocks).trim().length > 0;
	const toolCalls = blocks.filter((block) => block?.type === "toolCall");

	if (hasText) turn.steps.push({ kind: toolCalls.length > 0 ? "text" : "answer" });
	for (const call of toolCalls) {
		const name = typeof call.name === "string" ? call.name : "tool";
		const step: TurnStep = { kind: "tool", label: name };
		turn.steps.push(step);
		if (typeof call.id === "string") toolSteps.set(call.id, step);
		countTool(turn, name);
	}
	if (message.stopReason === "error" || message.stopReason === "aborted") {
		turn.steps.push({ kind: "error", label: message.stopReason });
		turn.hasError = true;
	}

	turn.outputTokens += message.usage?.output ?? 0;
	if (message.model) turn.model = message.model;
}

function countTool(turn: SessionTurn, name: string): void {
	turn.toolCounts.set(name, (turn.toolCounts.get(name) ?? 0) + 1);
}
