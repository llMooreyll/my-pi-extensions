import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GpuVramInfo, LlamaModelInfo, LlamaSwapSnapshot, ModelRuntimeState } from "./types.js";

const execFileAsync = promisify(execFile);

interface RawV1Model {
	id?: string;
	context_window?: number;
	context_length?: number;
	capabilities?: { function_calling?: boolean };
	meta?: {
		n_ctx?: number;
		llamaswap?: { upstream?: string; type?: string };
	};
	status?: { value?: string };
}

interface RawRunningEntry {
	model?: string;
	id?: string;
	state?: string;
}

export function normalizeState(raw: string | undefined): ModelRuntimeState {
	const v = (raw ?? "").trim().toLowerCase();
	if (v === "ready" || v === "loaded" || v === "running") return "ready";
	if (v === "starting" || v === "loading") return "starting";
	if (v === "stopping" || v === "unloading") return "stopping";
	if (v === "unloaded" || v === "stopped" || v === "") return "unloaded";
	return "unknown";
}

export function mergeModelsAndRunning(
	rawModels: RawV1Model[],
	rawRunning: RawRunningEntry[],
): LlamaModelInfo[] {
	const runningMap = new Map<string, ModelRuntimeState>();
	for (const r of rawRunning) {
		const id = (r.model ?? r.id ?? "").trim();
		if (!id) continue;
		runningMap.set(id, normalizeState(r.state ?? "ready"));
	}

	const byId = new Map<string, LlamaModelInfo>();
	for (const m of rawModels) {
		const id = (m.id ?? "").trim();
		if (!id) continue;
		const fromRunning = runningMap.get(id);
		const fromStatus = normalizeState(m.status?.value);
		const state: ModelRuntimeState = fromRunning ?? fromStatus;
		const running = state === "ready" || state === "starting" || state === "stopping";
		const ctx = m.context_window ?? m.context_length ?? m.meta?.n_ctx;
		byId.set(id, {
			id,
			state,
			running,
			contextWindow: typeof ctx === "number" && ctx > 0 ? ctx : undefined,
			functionCalling: m.capabilities?.function_calling,
			upstream: m.meta?.llamaswap?.upstream,
		});
	}

	for (const [id, state] of runningMap.entries()) {
		if (!byId.has(id)) {
			byId.set(id, {
				id,
				state,
				running: state === "ready" || state === "starting" || state === "stopping",
			});
		}
	}

	const rank = (s: ModelRuntimeState): number => {
		if (s === "ready") return 0;
		if (s === "starting") return 1;
		if (s === "stopping") return 2;
		if (s === "unloaded") return 3;
		return 4;
	};

	return [...byId.values()].sort((a, b) => {
		const dr = rank(a.state) - rank(b.state);
		if (dr !== 0) return dr;
		return a.id.localeCompare(b.id);
	});
}

export function formatContextWindow(ctx?: number): string {
	if (!ctx || ctx <= 0) return "";
	if (ctx >= 1_048_576 && ctx % 1_048_576 === 0) return `${ctx / 1_048_576}M`;
	if (ctx >= 1024) return `${Math.round(ctx / 1024)}K`;
	return String(ctx);
}

export async function queryGpuVram(): Promise<GpuVramInfo | undefined> {
	try {
		const { stdout } = await execFileAsync(
			"nvidia-smi",
			["--query-gpu=name,memory.used,memory.free,memory.total", "--format=csv,noheader,nounits"],
			{ timeout: 2500 },
		);
		const line = stdout.trim().split("\n")[0];
		if (!line) return undefined;
		const parts = line.split(",").map((s) => s.trim());
		if (parts.length < 4) return undefined;
		const usedMiB = Number(parts[1]);
		const freeMiB = Number(parts[2]);
		const totalMiB = Number(parts[3]);
		if (!Number.isFinite(usedMiB) || !Number.isFinite(totalMiB) || totalMiB <= 0) return undefined;
		return {
			name: parts[0] || "GPU",
			usedMiB,
			freeMiB: Number.isFinite(freeMiB) ? freeMiB : Math.max(0, totalMiB - usedMiB),
			totalMiB,
		};
	} catch {
		return undefined;
	}
}

async function fetchJson<T>(url: string, timeoutMs: number): Promise<T> {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		const res = await fetch(url, { signal: ctrl.signal });
		if (!res.ok) {
			throw new Error(`HTTP ${res.status} ${res.statusText}`);
		}
		return (await res.json()) as T;
	} finally {
		clearTimeout(timer);
	}
}

export async function fetchSnapshot(baseUrl: string, timeoutMs = 10_000): Promise<LlamaSwapSnapshot> {
	const fetchedAtMs = Date.now();
	const gpuPromise = queryGpuVram();
	try {
		const [modelsRes, runningRes, versionRes, gpu] = await Promise.all([
			fetchJson<{ data?: RawV1Model[] }>(`${baseUrl}/v1/models`, timeoutMs),
			fetchJson<{ running?: RawRunningEntry[] }>(`${baseUrl}/running`, timeoutMs).catch(() => ({
				running: [] as RawRunningEntry[],
			})),
			fetchJson<{ version?: string }>(`${baseUrl}/api/version`, timeoutMs).catch(() => ({
				version: undefined,
			})),
			gpuPromise,
		]);

		const models = mergeModelsAndRunning(modelsRes.data ?? [], runningRes.running ?? []);
		return {
			baseUrl,
			version: versionRes.version,
			fetchedAtMs,
			models,
			gpu,
		};
	} catch (err) {
		const gpu = await gpuPromise;
		const msg = err instanceof Error ? err.message : String(err);
		return {
			baseUrl,
			fetchedAtMs,
			models: [],
			gpu,
			error: msg,
		};
	}
}

export async function loadModel(baseUrl: string, modelId: string, timeoutMs = 120_000): Promise<void> {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		const encoded = encodeURIComponent(modelId);
		const res = await fetch(`${baseUrl}/upstream/${encoded}/health?_=${Date.now()}`, {
			method: "GET",
			signal: ctrl.signal,
		});
		if (!res.ok) {
			const txt = await res.text().catch(() => "");
			throw new Error(`Load failed (HTTP ${res.status}): ${txt.trim().slice(0, 160) || res.statusText}`);
		}
	} finally {
		clearTimeout(timer);
	}
}

export async function unloadModel(baseUrl: string, modelId: string, timeoutMs = 30_000): Promise<void> {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		const encoded = encodeURIComponent(modelId);
		const res = await fetch(`${baseUrl}/api/models/unload/${encoded}`, {
			method: "POST",
			signal: ctrl.signal,
		});
		if (!res.ok) {
			const txt = await res.text().catch(() => "");
			throw new Error(`Unload failed (HTTP ${res.status}): ${txt.trim().slice(0, 160) || res.statusText}`);
		}
	} finally {
		clearTimeout(timer);
	}
}

export async function unloadAllModels(baseUrl: string, timeoutMs = 30_000): Promise<void> {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		let res = await fetch(`${baseUrl}/api/models/unload`, {
			method: "POST",
			signal: ctrl.signal,
		});
		if (res.status === 404 || res.status === 405) {
			res = await fetch(`${baseUrl}/unload`, { method: "GET", signal: ctrl.signal });
		}
		if (!res.ok) {
			const txt = await res.text().catch(() => "");
			throw new Error(`Unload all failed (HTTP ${res.status}): ${txt.trim().slice(0, 160) || res.statusText}`);
		}
	} finally {
		clearTimeout(timer);
	}
}
