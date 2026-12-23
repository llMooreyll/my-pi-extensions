import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	fetchSnapshot,
	formatContextWindow,
	loadModel,
	unloadAllModels,
	unloadModel,
} from "./client.js";
import { getConfigPath, loadConfig, normalizeBaseUrl, saveConfig } from "./config.js";
import { LlamaSwapOverlayComponent } from "./overlay.js";
import type { LlamaOverlayAction, LlamaSwapConfig, LlamaSwapSnapshot } from "./types.js";

const SUBCOMMANDS = [
	{ value: "status", label: "status", description: "Show running llama-swap models and VRAM as text" },
	{ value: "load", label: "load <model>", description: "Load a specific model on llama-swap" },
	{ value: "unload", label: "unload [model|all]", description: "Unload one model or all running models" },
	{ value: "config", label: "config", description: "Configure llama-swap base URL" },
	{ value: "help", label: "help", description: "Show /llama command help" },
];

function formatPlainStatus(snap: LlamaSwapSnapshot): string {
	if (snap.error && snap.models.length === 0) {
		return `llama-swap (${snap.baseUrl}) unreachable: ${snap.error}`;
	}
	const lines: string[] = [];
	const ver = snap.version ? ` ${snap.version}` : "";
	lines.push(`llama-swap (${snap.baseUrl})${ver}`);
	if (snap.gpu) {
		const used = (snap.gpu.usedMiB / 1024).toFixed(1);
		const total = (snap.gpu.totalMiB / 1024).toFixed(1);
		const free = (snap.gpu.freeMiB / 1024).toFixed(1);
		lines.push(`VRAM: ${used} / ${total} GiB (free ${free} GiB)`);
	}
	for (const m of snap.models) {
		const icon = m.state === "ready" ? "●" : m.state === "starting" ? "◌" : "○";
		const ctx = formatContextWindow(m.contextWindow);
		lines.push(`  ${icon} ${m.id} [${m.state}]${ctx ? ` (ctx:${ctx})` : ""}`);
	}
	return lines.join("\n");
}

export default function llamaSwapExtension(pi: ExtensionAPI) {
	let config: LlamaSwapConfig = loadConfig();
	let cachedSnapshot: LlamaSwapSnapshot | undefined;

	async function refreshSnapshot(): Promise<LlamaSwapSnapshot> {
		const snap = await fetchSnapshot(config.baseUrl, config.requestTimeoutMs);
		cachedSnapshot = snap;
		return snap;
	}

	async function runConfigWizard(ctx: ExtensionCommandContext): Promise<boolean> {
		if (!ctx.hasUI) {
			ctx.ui.notify(`Edit config at ${getConfigPath()}`, "info");
			return false;
		}
		const urlInput = await ctx.ui.input("llama-swap base URL:", config.baseUrl);
		if (urlInput === undefined) return false;
		const normalized = normalizeBaseUrl(urlInput);
		if (!normalized) {
			ctx.ui.notify("Cancelled: base URL cannot be empty.", "warning");
			return false;
		}
		config = { ...config, baseUrl: normalized };
		saveConfig(config);
		cachedSnapshot = undefined;
		ctx.ui.notify(`Saved llama-swap URL: ${normalized}`, "info");
		return true;
	}

	async function openOverlay(ctx: ExtensionCommandContext): Promise<void> {
		while (true) {
			const action = await ctx.ui.custom<LlamaOverlayAction>(
				(tui, theme, _kb, done) =>
					new LlamaSwapOverlayComponent(
						tui,
						theme,
						{
							initialSnapshot: cachedSnapshot,
							activePiModelId: ctx.model?.id,
							refresh: () => refreshSnapshot(),
							onLoadModel: (id) => loadModel(config.baseUrl, id, config.loadTimeoutMs),
							onUnloadModel: (id) => unloadModel(config.baseUrl, id),
							onUnloadAll: () => unloadAllModels(config.baseUrl),
						},
						done,
					),
				{
					overlay: true,
					overlayOptions: {
						anchor: "center",
						width: "82%",
						maxHeight: "85%",
					},
				},
			);

			if (!action || action.type === "close") return;
			if (action.type === "open-config") {
				const changed = await runConfigWizard(ctx);
				if (!changed) return;
			}
		}
	}

	pi.registerCommand("llama", {
		description: "Open llama-swap model manager popup to inspect, load, or unload local models",
		getArgumentCompletions: (prefix) => {
			const lower = prefix.toLowerCase();
			const modelIds = (cachedSnapshot?.models ?? []).map((m) => m.id);
			const dynamicItems = [
				...modelIds.map((id) => ({ value: `load ${id}`, label: `load ${id}`, description: "Load model" })),
				...modelIds.map((id) => ({ value: `unload ${id}`, label: `unload ${id}`, description: "Unload model" })),
				{ value: "unload all", label: "unload all", description: "Unload all running models" },
			];
			const matches = [...SUBCOMMANDS, ...dynamicItems].filter((item) =>
				item.value.toLowerCase().startsWith(lower),
			);
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			config = loadConfig();
			const raw = args.trim();
			const parts = raw ? raw.split(/\s+/) : [];
			const sub = (parts[0] ?? "").toLowerCase();
			const target = parts.slice(1).join(" ").trim();

			if (sub === "help" || sub === "-h" || sub === "--help") {
				ctx.ui.notify(
					[
						"/llama                 Open interactive model manager popup",
						"/llama status          Show models and GPU VRAM as plain text",
						"/llama load <model>    Manually load a model into VRAM",
						"/llama unload [model]  Unload one model (or all if omitted / 'all')",
						"/llama config          Configure llama-swap base URL",
					].join("\n"),
					"info",
				);
				return;
			}

			if (sub === "config") {
				await runConfigWizard(ctx);
				return;
			}

			if (sub === "status") {
				const snap = await refreshSnapshot();
				ctx.ui.notify(formatPlainStatus(snap), snap.error && snap.models.length === 0 ? "error" : "info");
				return;
			}

			if (sub === "load") {
				if (!target) {
					ctx.ui.notify("Usage: /llama load <model-id>", "warning");
					return;
				}
				ctx.ui.notify(`Loading ${target} on ${config.baseUrl}…`, "info");
				const t0 = Date.now();
				try {
					await loadModel(config.baseUrl, target, config.loadTimeoutMs);
					const s = ((Date.now() - t0) / 1000).toFixed(1);
					await refreshSnapshot();
					ctx.ui.notify(`Loaded ${target} (${s}s)`, "info");
				} catch (err) {
					ctx.ui.notify(`Failed to load ${target}: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			if (sub === "unload") {
				try {
					if (!target || target.toLowerCase() === "all") {
						await unloadAllModels(config.baseUrl);
						await refreshSnapshot();
						ctx.ui.notify("Unloaded all llama-swap models.", "info");
					} else {
						await unloadModel(config.baseUrl, target);
						await refreshSnapshot();
						ctx.ui.notify(`Unloaded ${target}.`, "info");
					}
				} catch (err) {
					ctx.ui.notify(`Unload failed: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			if (sub === "") {
				if (!ctx.hasUI || ctx.mode !== "tui") {
					const snap = await refreshSnapshot();
					ctx.ui.notify(formatPlainStatus(snap), snap.error && snap.models.length === 0 ? "error" : "info");
					return;
				}
				await openOverlay(ctx);
				return;
			}

			ctx.ui.notify(`Unknown /llama subcommand "${raw}". Run /llama help.`, "warning");
		},
	});
}
