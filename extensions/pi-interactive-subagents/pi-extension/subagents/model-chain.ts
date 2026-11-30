/**
 * Model and thinking-level resolution shared by `subagent` and `team_spawn`.
 *
 * Models the caller names are resolved strictly, so a wrong name fails before a
 * pane is created, with the list of usable models in the error. Models from an
 * agent definition follow as fallbacks; unusable ones there are skipped.
 */

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/** Split a `:level` thinking suffix off one model entry. */
export function splitThinkingSuffix(entry: string): { model: string; thinking?: ThinkingLevel } {
  const colon = entry.lastIndexOf(":");
  const suffix = colon > 0 ? entry.slice(colon + 1) : "";
  return isThinkingLevel(suffix) ? { model: entry.slice(0, colon), thinking: suffix } : { model: entry };
}

export interface ModelSource {
  /** Models with configured credentials. */
  getAvailable(): Array<{ provider: string; id: string }>;
}

export type ModelChoice =
  | {
      ok: true;
      /** Exact provider/id for `--model`; undefined leaves the child on Pi's default model. */
      primary?: string;
      /** Tried in order by the child after a turn fails. */
      fallbacks: string[];
      /** Applies to the primary model only. */
      thinking?: ThinkingLevel;
      /** One line for tool results, e.g. "a/b (thinking high); fallback: c/d". */
      summary: string;
    }
  | { ok: false; error: string };

function parseEntries(spec: string | undefined): Array<{ model: string; thinking?: ThinkingLevel }> {
  return (spec ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map(splitThinkingSuffix);
}

type Lookup = { ok: true; ref: string } | { ok: false; reason: "unknown" | "ambiguous"; candidates: string[] };

/** Exact provider/id, or a bare model id that only one usable provider offers. */
function lookup(entry: string, available: Array<{ provider: string; id: string }>): Lookup {
  const lower = entry.toLowerCase();
  const exact = available.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower);
  if (exact) return { ok: true, ref: `${exact.provider}/${exact.id}` };
  const byId = available.filter((m) => m.id.toLowerCase() === lower);
  if (byId.length === 1) return { ok: true, ref: `${byId[0].provider}/${byId[0].id}` };
  if (byId.length > 1) return { ok: false, reason: "ambiguous", candidates: byId.map((m) => `${m.provider}/${m.id}`) };
  return { ok: false, reason: "unknown", candidates: [] };
}

function usableList(available: Array<{ provider: string; id: string }>): string {
  const refs = available.map((m) => `${m.provider}/${m.id}`).sort();
  return refs.length > 0 ? refs.join("\n") : "(none)";
}

/**
 * Order: the caller's models, then the agent definition's models as fallbacks.
 * Thinking: the explicit parameter, then the primary entry's `:level` suffix,
 * then the agent definition's `thinking`.
 */
export function resolveModelChoice(
  input: { requested?: string; agentModel?: string; thinking?: string; agentThinking?: string },
  registry: ModelSource,
): ModelChoice {
  const available = registry.getAvailable();
  const requested = parseEntries(input.requested);
  const fromAgent = parseEntries(input.agentModel);

  const chain: Array<{ ref: string; thinking?: ThinkingLevel }> = [];
  for (const entry of requested) {
    const found = lookup(entry.model, available);
    if (!found.ok) {
      const error =
        found.reason === "ambiguous"
          ? `Model "${entry.model}" is offered by several providers: ${found.candidates.join(", ")}. ` +
            `Ask the user which one to use; do not choose yourself.`
          : `Model "${entry.model}" is unknown or has no credentials. Usable models (provider/id):\n${usableList(available)}`;
      return { ok: false, error };
    }
    chain.push({ ref: found.ref, thinking: entry.thinking });
  }

  const unavailable: string[] = [];
  for (const entry of fromAgent) {
    const found = lookup(entry.model, available);
    if (found.ok) chain.push({ ref: found.ref, thinking: entry.thinking });
    else unavailable.push(entry.model);
  }
  if (requested.length === 0 && fromAgent.length > 0 && chain.length === 0) {
    return {
      ok: false,
      error:
        `None of the agent's models is usable (unknown or no credentials): ${unavailable.join(", ")}. ` +
        `Ask the user which model to use; do not pick a model yourself.`,
    };
  }

  const refs = [...new Set(chain.map((c) => c.ref))];
  const primary = refs[0];
  const thinking =
    (isThinkingLevel(input.thinking) ? input.thinking : undefined) ??
    chain[0]?.thinking ??
    (isThinkingLevel(input.agentThinking) ? input.agentThinking : undefined);
  const fallbacks = refs.slice(1);

  const parts = [`${primary ?? "Pi's default model"}${thinking ? ` (thinking ${thinking})` : ""}`];
  if (fallbacks.length > 0) parts.push(`fallback: ${fallbacks.join(", ")}`);
  return { ok: true, primary, fallbacks, thinking, summary: parts.join("; ") };
}
