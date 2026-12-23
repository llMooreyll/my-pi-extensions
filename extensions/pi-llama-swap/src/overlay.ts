import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, matchesKey, truncateToWidth, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { formatContextWindow } from "./client.js";
import type { GpuVramInfo, LlamaModelInfo, LlamaOverlayAction, LlamaSwapSnapshot } from "./types.js";

export interface LlamaOverlayCallbacks {
	initialSnapshot?: LlamaSwapSnapshot;
	activePiModelId?: string;
	refresh: () => Promise<LlamaSwapSnapshot>;
	onLoadModel: (modelId: string) => Promise<void>;
	onUnloadModel: (modelId: string) => Promise<void>;
	onUnloadAll: () => Promise<void>;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function formatGiB(mib: number): string {
	return `${(mib / 1024).toFixed(1)} GiB`;
}

function renderVramBar(gpu: GpuVramInfo, barWidth: number, theme: Theme): string {
	const ratio = Math.max(0, Math.min(1, gpu.usedMiB / Math.max(1, gpu.totalMiB)));
	const filled = Math.round(ratio * barWidth);
	const empty = Math.max(0, barWidth - filled);
	const color = ratio >= 0.9 ? "error" : ratio >= 0.7 ? "warning" : "success";
	const pct = Math.round(ratio * 100);
	return (
		theme.fg(color, "█".repeat(filled)) +
		theme.fg("dim", "░".repeat(empty)) +
		" " +
		theme.fg(color, `${pct}%`) +
		" " +
		theme.fg("muted", `(${formatGiB(gpu.usedMiB)} / ${formatGiB(gpu.totalMiB)}, free ${formatGiB(gpu.freeMiB)})`)
	);
}

export class LlamaSwapOverlayComponent implements Component {
	private snapshot: LlamaSwapSnapshot | undefined;
	private selectedIndex = 0;
	private busy = false;
	private busyLabel = "";
	private statusNote: { text: string; kind: "info" | "success" | "warning" | "error" } | undefined;
	private spinnerIdx = 0;
	private spinnerTimer: ReturnType<typeof setInterval> | undefined;
	private disposed = false;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly callbacks: LlamaOverlayCallbacks,
		private readonly done: (action: LlamaOverlayAction) => void,
	) {
		this.snapshot = callbacks.initialSnapshot;
		void this.runRefresh("Fetching models…");
	}

	private startSpinner(): void {
		if (this.spinnerTimer) return;
		this.spinnerTimer = setInterval(() => {
			if (this.disposed || !this.busy) {
				this.stopSpinner();
				return;
			}
			this.spinnerIdx = (this.spinnerIdx + 1) % SPINNER.length;
			this.tui.requestRender();
		}, 120);
	}

	private stopSpinner(): void {
		if (this.spinnerTimer) {
			clearInterval(this.spinnerTimer);
			this.spinnerTimer = undefined;
		}
	}

	invalidate(): void {
		// Dynamic render
	}

	dispose(): void {
		this.disposed = true;
		this.stopSpinner();
	}

	private getSelectedModel(): LlamaModelInfo | undefined {
		const models = this.snapshot?.models ?? [];
		if (models.length === 0) return undefined;
		const idx = Math.max(0, Math.min(this.selectedIndex, models.length - 1));
		this.selectedIndex = idx;
		return models[idx];
	}

	private preserveSelection(prevId: string | undefined): void {
		const models = this.snapshot?.models ?? [];
		if (models.length === 0) {
			this.selectedIndex = 0;
			return;
		}
		if (prevId) {
			const nextIdx = models.findIndex((m) => m.id === prevId);
			if (nextIdx >= 0) {
				this.selectedIndex = nextIdx;
				return;
			}
		}
		this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, models.length - 1));
	}

	private async runRefresh(label = "Refreshing…"): Promise<void> {
		if (this.busy) return;
		const prevId = this.getSelectedModel()?.id;
		this.busy = true;
		this.busyLabel = label;
		this.startSpinner();
		this.tui.requestRender();

		try {
			const next = await this.callbacks.refresh();
			if (this.disposed) return;
			this.snapshot = next;
			this.preserveSelection(prevId);
			if (next.error) {
				this.statusNote = { text: `Connection error: ${next.error}`, kind: "error" };
			}
		} catch (err) {
			if (this.disposed) return;
			this.statusNote = { text: err instanceof Error ? err.message : String(err), kind: "error" };
		} finally {
			if (!this.disposed) {
				this.busy = false;
				this.busyLabel = "";
				this.stopSpinner();
				this.tui.requestRender();
			}
		}
	}

	private async runAction(
		label: string,
		fn: () => Promise<void>,
		successMsg: (elapsedSec: string) => string,
	): Promise<void> {
		if (this.busy) return;
		const prevId = this.getSelectedModel()?.id;
		const t0 = Date.now();
		this.busy = true;
		this.busyLabel = label;
		this.statusNote = undefined;
		this.startSpinner();
		this.tui.requestRender();

		try {
			await fn();
			const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
			const next = await this.callbacks.refresh();
			if (this.disposed) return;
			this.snapshot = next;
			this.preserveSelection(prevId);
			this.statusNote = { text: successMsg(elapsed), kind: "success" };
		} catch (err) {
			if (this.disposed) return;
			const msg = err instanceof Error ? err.message : String(err);
			this.statusNote = { text: msg, kind: "error" };
			try {
				const next = await this.callbacks.refresh();
				if (!this.disposed) {
					this.snapshot = next;
					this.preserveSelection(prevId);
				}
			} catch {
				// Ignore secondary refresh error
			}
		} finally {
			if (!this.disposed) {
				this.busy = false;
				this.busyLabel = "";
				this.stopSpinner();
				this.tui.requestRender();
			}
		}
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "ctrl+c")) {
			this.done({ type: "close" });
			return;
		}
		if (this.busy) return;

		const models = this.snapshot?.models ?? [];

		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			if (models.length > 0) {
				this.selectedIndex = (this.selectedIndex - 1 + models.length) % models.length;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			if (models.length > 0) {
				this.selectedIndex = (this.selectedIndex + 1) % models.length;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "r")) {
			this.statusNote = undefined;
			void this.runRefresh("Refreshing models & VRAM…");
			return;
		}
		if (matchesKey(data, "c")) {
			this.done({ type: "open-config" });
			return;
		}
		if (matchesKey(data, "a") || data === "U") {
			void this.runAction(
				"Unloading all models…",
				() => this.callbacks.onUnloadAll(),
				(s) => `Unloaded all models (${s}s)`,
			);
			return;
		}

		const sel = this.getSelectedModel();
		if (!sel) return;

		if (matchesKey(data, "enter") || data === " ") {
			if (sel.running) {
				void this.runAction(
					`Unloading ${sel.id}…`,
					() => this.callbacks.onUnloadModel(sel.id),
					(s) => `Unloaded ${sel.id} (${s}s)`,
				);
			} else {
				void this.runAction(
					`Loading ${sel.id} (this may take 10–40s)…`,
					() => this.callbacks.onLoadModel(sel.id),
					(s) => `Loaded ${sel.id} (${s}s)`,
				);
			}
			return;
		}

		if (matchesKey(data, "l")) {
			void this.runAction(
				`Loading ${sel.id} (this may take ~10s)…`,
				() => this.callbacks.onLoadModel(sel.id),
				(s) => `Loaded ${sel.id} (${s}s)`,
			);
			return;
		}

		if (matchesKey(data, "u")) {
			if (!sel.running) {
				this.statusNote = { text: `${sel.id} is already unloaded`, kind: "info" };
				this.tui.requestRender();
				return;
			}
			void this.runAction(
				`Unloading ${sel.id}…`,
				() => this.callbacks.onUnloadModel(sel.id),
				(s) => `Unloaded ${sel.id} (${s}s)`,
			);
		}
	}

	render(width: number): string[] {
		const theme = this.theme;
		const safeWidth = Math.max(46, width);
		const innerWidth = Math.max(24, safeWidth - 4);

		const borderColor = (s: string) => theme.fg("border", s);
		const boxLine = (content: string): string => {
			const truncated = truncateToWidth(content, innerWidth, "…");
			const pad = Math.max(0, innerWidth - visibleWidth(truncated));
			return `${borderColor("│")} ${truncated}${" ".repeat(pad)} ${borderColor("│")}`;
		};
		const dividerLine = (): string => borderColor(`├${"─".repeat(safeWidth - 2)}┤`);

		const snap = this.snapshot;
		const models = snap?.models ?? [];
		const runningCount = models.filter((m) => m.running).length;
		const unloadedCount = models.length - runningCount;

		const verTag = snap?.version ? theme.fg("dim", ` ${snap.version}`) : "";
		const urlTag = theme.fg("muted", snap?.baseUrl ?? "");
		const headerLine1 = `${theme.bold(theme.fg("accent", "llama-swap Models"))}  ${urlTag}${verTag}`;

		const summaryBadge =
			runningCount > 0
				? theme.fg("success", `● ${runningCount} running`) + theme.fg("dim", ` · ${unloadedCount} unloaded`)
				: models.length > 0
					? theme.fg("dim", `○ all ${models.length} unloaded`)
					: theme.fg("warning", "no models");

		const gpuPart = snap?.gpu
			? `${theme.fg("muted", "VRAM")} ${renderVramBar(snap.gpu, innerWidth >= 70 ? 12 : 8, theme)}`
			: "";
		const headerLine2 = [summaryBadge, gpuPart].filter(Boolean).join(theme.fg("dim", "  │  "));

		const bodyLines: string[] = [];

		if (snap?.error && models.length === 0) {
			bodyLines.push(theme.fg("error", `Unable to reach llama-swap: ${snap.error}`));
			bodyLines.push(theme.fg("muted", "Check llama-swap.service or press [c] to change base URL."));
		} else if (!snap) {
			bodyLines.push(theme.fg("muted", "Connecting to llama-swap…"));
		} else if (models.length === 0) {
			bodyLines.push(theme.fg("warning", "No models configured in llama-swap."));
		} else {
			models.forEach((m, idx) => {
				const selected = idx === this.selectedIndex;
				const cursor = selected ? theme.fg("accent", "❯") : " ";

				let stateBadge: string;
				if (m.state === "ready") {
					stateBadge = theme.fg("success", "● running ");
				} else if (m.state === "starting") {
					stateBadge = theme.fg("warning", "◌ loading ");
				} else if (m.state === "stopping") {
					stateBadge = theme.fg("warning", "◌ stopping");
				} else {
					stateBadge = theme.fg("dim", "○ unloaded");
				}

				const nameText = selected ? theme.bold(theme.fg("accent", m.id)) : theme.fg("text", m.id);
				const ctxStr = formatContextWindow(m.contextWindow);
				const metaParts: string[] = [];
				if (ctxStr) metaParts.push(theme.fg("muted", `ctx:${ctxStr}`));
				if (m.functionCalling) metaParts.push(theme.fg("dim", "tools"));
				if (this.callbacks.activePiModelId && this.callbacks.activePiModelId === m.id) {
					metaParts.push(theme.fg("accent", "[pi active]"));
				}

				const metaSuffix = metaParts.length > 0 ? `  ${metaParts.join(theme.fg("dim", " · "))}` : "";
				bodyLines.push(`${cursor} ${stateBadge}  ${nameText}${metaSuffix}`);
			});
		}

		// Status / busy feedback line
		bodyLines.push("");
		if (this.busy) {
			const spin = SPINNER[this.spinnerIdx % SPINNER.length]!;
			bodyLines.push(theme.fg("warning", `${spin} ${this.busyLabel}`));
		} else if (this.statusNote) {
			const color =
				this.statusNote.kind === "success"
					? "success"
					: this.statusNote.kind === "error"
						? "error"
						: this.statusNote.kind === "warning"
							? "warning"
							: "muted";
			const icon = this.statusNote.kind === "success" ? "✓ " : this.statusNote.kind === "error" ? "✗ " : "";
			bodyLines.push(theme.fg(color, `${icon}${this.statusNote.text}`));
		} else {
			const sel = this.getSelectedModel();
			if (sel) {
				const nextOp = sel.running ? "Unload" : "Load";
				bodyLines.push(theme.fg("dim", `Selected: ${sel.id} — press [Enter] to ${nextOp}`));
			} else {
				bodyLines.push(theme.fg("dim", "Press [r] to refresh or [q/Esc] to close."));
			}
		}

		const footerHints = [
			`${theme.fg("accent", "[↑/↓]")} ${theme.fg("muted", "Select")}`,
			`${theme.fg("accent", "[Enter]")} ${theme.fg("muted", "Toggle")}`,
			`${theme.fg("accent", "[l]")} ${theme.fg("muted", "Load")}`,
			`${theme.fg("accent", "[u]")} ${theme.fg("muted", "Unload")}`,
			`${theme.fg("accent", "[a]")} ${theme.fg("muted", "Unload All")}`,
			`${theme.fg("accent", "[r]")} ${theme.fg("muted", "Refresh")}`,
			`${theme.fg("accent", "[c]")} ${theme.fg("muted", "Config")}`,
			`${theme.fg("accent", "[q/Esc]")} ${theme.fg("muted", "Close")}`,
		].join("  ");

		const lines: string[] = [];
		lines.push(borderColor(`╭${"─".repeat(safeWidth - 2)}╮`));
		lines.push(boxLine(headerLine1));
		lines.push(boxLine(headerLine2));
		lines.push(dividerLine());
		for (const line of bodyLines) {
			lines.push(boxLine(line));
		}
		lines.push(dividerLine());
		lines.push(boxLine(footerHints));
		lines.push(borderColor(`╰${"─".repeat(safeWidth - 2)}╯`));
		return lines;
	}
}
