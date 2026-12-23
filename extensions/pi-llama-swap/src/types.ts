export type ModelRuntimeState = "ready" | "starting" | "stopping" | "unloaded" | "unknown";

export interface LlamaSwapConfig {
	baseUrl: string;
	loadTimeoutMs: number;
	requestTimeoutMs: number;
}

export interface LlamaModelInfo {
	id: string;
	state: ModelRuntimeState;
	running: boolean;
	contextWindow?: number;
	functionCalling?: boolean;
	upstream?: string;
}

export interface GpuVramInfo {
	name: string;
	usedMiB: number;
	freeMiB: number;
	totalMiB: number;
}

export interface LlamaSwapSnapshot {
	baseUrl: string;
	version?: string;
	fetchedAtMs: number;
	models: LlamaModelInfo[];
	gpu?: GpuVramInfo;
	error?: string;
}

export type LlamaOverlayAction =
	| { type: "close" }
	| { type: "open-config" };
