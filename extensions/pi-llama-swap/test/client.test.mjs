import assert from "node:assert/strict";
import test from "node:test";
import { formatContextWindow, mergeModelsAndRunning, normalizeState } from "../dist/client.js";
import { normalizeBaseUrl } from "../dist/config.js";

test("normalizeState maps llama-swap states cleanly", () => {
	assert.equal(normalizeState("ready"), "ready");
	assert.equal(normalizeState("loaded"), "ready");
	assert.equal(normalizeState("starting"), "starting");
	assert.equal(normalizeState("unloaded"), "unloaded");
	assert.equal(normalizeState(""), "unloaded");
});

test("mergeModelsAndRunning sorts running models first and attaches metadata", () => {
	const merged = mergeModelsAndRunning(
		[
			{ id: "Index-Translate-9B", status: { value: "unloaded" }, meta: { n_ctx: 8192 } },
			{
				id: "Qwen4-35B-A3B",
				context_window: 131072,
				capabilities: { function_calling: true },
				status: { value: "unloaded" },
			},
			{ id: "Qwen4-35B-A3B-256K", context_window: 262144, status: { value: "unloaded" } },
		],
		[{ model: "Qwen4-35B-A3B", state: "ready" }],
	);

	assert.equal(merged.length, 3);
	assert.equal(merged[0].id, "Qwen4-35B-A3B");
	assert.equal(merged[0].running, true);
	assert.equal(merged[0].state, "ready");
	assert.equal(merged[0].contextWindow, 131072);
	assert.equal(merged[0].functionCalling, true);
	assert.equal(merged[1].id, "Index-Translate-9B");
	assert.equal(merged[1].running, false);
	assert.equal(merged[2].id, "Qwen4-35B-A3B-256K");
});

test("formatContextWindow and normalizeBaseUrl work as expected", () => {
	assert.equal(formatContextWindow(8192), "8K");
	assert.equal(formatContextWindow(131072), "128K");
	assert.equal(formatContextWindow(262144), "256K");
	assert.equal(formatContextWindow(1048576), "1M");
	assert.equal(normalizeBaseUrl("127.0.0.1:8080/v1/"), "http://127.0.0.1:8080");
	assert.equal(normalizeBaseUrl("http://localhost:8080/"), "http://localhost:8080");
});
