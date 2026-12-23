import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { LlamaSwapConfig } from "./types.js";

export const DEFAULT_CONFIG: LlamaSwapConfig = {
	baseUrl: "http://127.0.0.1:8080",
	loadTimeoutMs: 240_000,
	requestTimeoutMs: 10_000,
};

export function getConfigPath(): string {
	return join(homedir(), ".pi", "agent", "pi-llama-swap.json");
}

export function normalizeBaseUrl(raw: string): string {
	let url = raw.trim();
	if (!url) return "";
	if (!/^https?:\/\//i.test(url)) {
		url = `http://${url}`;
	}
	return url.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

export function loadConfig(): LlamaSwapConfig {
	const path = getConfigPath();
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<LlamaSwapConfig>;
		const baseUrl = normalizeBaseUrl(raw.baseUrl ?? "") || DEFAULT_CONFIG.baseUrl;
		const loadTimeoutMs =
			typeof raw.loadTimeoutMs === "number" && raw.loadTimeoutMs >= 5_000
				? raw.loadTimeoutMs
				: DEFAULT_CONFIG.loadTimeoutMs;
		const requestTimeoutMs =
			typeof raw.requestTimeoutMs === "number" && raw.requestTimeoutMs >= 1_000
				? raw.requestTimeoutMs
				: DEFAULT_CONFIG.requestTimeoutMs;
		return { baseUrl, loadTimeoutMs, requestTimeoutMs };
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

export function saveConfig(config: LlamaSwapConfig): void {
	const path = getConfigPath();
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}
