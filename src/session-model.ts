/**
 * Session Model Tracking
 *
 * OpenCode's API prompt endpoint resolves the model from the agent default /
 * global default config when `body.model` is omitted — NOT from the session's
 * last-used model. This means a turn interrupted on one model (e.g. MiMo)
 * resumes on the user's default model (e.g. Ox) after the plugin injects a
 * continue/nudge/review prompt.
 *
 * To preserve the interrupted model, we track the `providerID`/`modelID` seen
 * on each assistant message and replay it on every plugin-injected prompt.
 */

import type { TypedPluginInput } from "./types.js";
import type { SessionState } from "./session-state.js";
import { getMessageRole } from "./typed-helpers.js";

/** Resolved model reference for `client.session.prompt({ body: { model } })`. */
export interface SessionModelRef {
  providerID: string;
  modelID: string;
}

/** Negative-cache TTL so a failing model lookup isn't retried on every injection. */
const MODEL_LOOKUP_TTL_MS = 60000;
/** How many recent messages to scan for the last assistant model. */
const MODEL_LOOKUP_LIMIT = 5;

/**
 * Record the model from an assistant message onto the session state.
 * Safe to call on every message.updated event — only assistant messages carry
 * providerID/modelID, and only valid non-empty pairs are stored.
 */
export function trackSessionModel(s: SessionState, info: { providerID?: string; modelID?: string }): void {
  const providerID = info.providerID;
  const modelID = info.modelID;
  if (typeof providerID === "string" && providerID && typeof modelID === "string" && modelID) {
    if (providerID !== s.lastProviderID || modelID !== s.lastModelID) {
      s.lastProviderID = providerID;
      s.lastModelID = modelID;
    }
  }
}

/** Forget the tracked model (used after an explicit-model prompt hard-fails). */
export function clearSessionModel(s: SessionState): void {
  s.lastProviderID = "";
  s.lastModelID = "";
}

/**
 * Resolve the session's last-used model.
 * Fast path: return the tracked model from state.
 * Fallback: on plugin restart / fresh state, fetch the recent messages via the
 * OpenCode API and extract the last assistant message's model. Failures are
 * negatively cached for MODEL_LOOKUP_TTL_MS so a missing/failing API doesn't get
 * hammered on every injection. Returns undefined when unavailable — callers then
 * omit `model` and fall back to server default behavior.
 */
export async function resolveSessionModel(
  sessionId: string,
  input: TypedPluginInput,
  s: SessionState | undefined,
  log: (...args: unknown[]) => void,
): Promise<SessionModelRef | undefined> {
  if (!s) return undefined;
  if (s.lastProviderID && s.lastModelID) {
    return { providerID: s.lastProviderID, modelID: s.lastModelID };
  }
  if (s.modelLookupFailedAt > 0 && Date.now() - s.modelLookupFailedAt < MODEL_LOOKUP_TTL_MS) {
    return undefined;
  }
  try {
    const resp = await input.client.session.messages({
      path: { id: sessionId },
      query: { limit: MODEL_LOOKUP_LIMIT },
    });
    const messages = Array.isArray(resp.data) ? (resp.data as Array<Record<string, unknown>>) : [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (getMessageRole(msg) !== "assistant") continue;
      const info =
        "info" in msg && msg.info && typeof msg.info === "object"
          ? (msg.info as Record<string, unknown>)
          : msg;
      const providerID = info.providerID;
      const modelID = info.modelID;
      if (typeof providerID === "string" && providerID && typeof modelID === "string" && modelID) {
        s.lastProviderID = providerID;
        s.lastModelID = modelID;
        s.modelLookupFailedAt = 0;
        log("resolved session model from messages API:", sessionId, providerID + "/" + modelID);
        return { providerID, modelID };
      }
    }
    s.modelLookupFailedAt = Date.now();
    return undefined;
  } catch (e) {
    s.modelLookupFailedAt = Date.now();
    log("session model lookup failed:", sessionId, String(e));
    return undefined;
  }
}

/**
 * Build a prompt body that carries `model` when available, otherwise omits it.
 * Centralizes the conditional spread so all injection sites stay consistent.
 */
export function withModel<T extends { type: string; [k: string]: unknown }>(
  model: SessionModelRef | undefined,
  parts: T[],
): { model?: SessionModelRef; parts: T[] } {
  return model ? { model, parts } : { parts };
}
