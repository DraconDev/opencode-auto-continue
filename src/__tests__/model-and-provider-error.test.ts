import { describe, it, expect, vi } from "vitest";
import {
  trackSessionModel,
  clearSessionModel,
  resolveSessionModel,
  withModel,
} from "../session-model.js";
import { isRetryableProviderError, handleSessionError } from "../session-handlers.js";
import { createSession } from "../session-state.js";
import { createReviewModule } from "../review.js";
import type { ReviewDeps } from "../review.js";

// ─── trackSessionModel / clearSessionModel ─────────────────────────────────

describe("trackSessionModel", () => {
  it("stores valid assistant providerID/modelID", () => {
    const s = createSession();
    trackSessionModel(s, { providerID: "opencode", modelID: "MiMo" });
    expect(s.lastProviderID).toBe("opencode");
    expect(s.lastModelID).toBe("MiMo");
  });

  it("ignores user messages and empty fields", () => {
    const s = createSession();
    trackSessionModel(s, { providerID: "opencode", modelID: "" });
    expect(s.lastProviderID).toBe("");
    expect(s.lastModelID).toBe("");
    trackSessionModel(s, { providerID: "", modelID: "MiMo" });
    expect(s.lastModelID).toBe("");
  });

  it("updates when the model changes", () => {
    const s = createSession();
    trackSessionModel(s, { providerID: "opencode", modelID: "MiMo" });
    trackSessionModel(s, { providerID: "opencode", modelID: "Ox" });
    expect(s.lastModelID).toBe("Ox");
  });

  it("clearSessionModel resets", () => {
    const s = createSession();
    trackSessionModel(s, { providerID: "opencode", modelID: "MiMo" });
    clearSessionModel(s);
    expect(s.lastProviderID).toBe("");
    expect(s.lastModelID).toBe("");
  });
});

// ─── resolveSessionModel ────────────────────────────────────────────────────

function mockInputWithMessages(messages: unknown[] | Error) {
  return {
    client: {
      session: {
        messages: vi.fn().mockImplementation(async () => {
          if (messages instanceof Error) throw messages;
          return { data: messages, error: undefined };
        }),
      },
    },
    directory: "/tmp",
  } as unknown as Parameters<typeof resolveSessionModel>[1];
}

describe("resolveSessionModel", () => {
  it("uses the tracked model without hitting the API", async () => {
    const s = createSession();
    s.lastProviderID = "opencode";
    s.lastModelID = "MiMo";
    const input = mockInputWithMessages([]);
    const model = await resolveSessionModel("sid", input, s, () => {});
    expect(model).toEqual({ providerID: "opencode", modelID: "MiMo" });
    expect(input.client.session.messages).not.toHaveBeenCalled();
  });

  it("falls back to the last assistant message via the API", async () => {
    const s = createSession();
    const input = mockInputWithMessages([
      { role: "user", info: { role: "user" } },
      { info: { role: "assistant", providerID: "opencode", modelID: "Ox" } },
    ]);
    const model = await resolveSessionModel("sid", input, s, () => {});
    expect(model).toEqual({ providerID: "opencode", modelID: "Ox" });
    // cached onto state for fast path next time
    expect(s.lastProviderID).toBe("opencode");
  });

  it("returns undefined when nothing is available and caches the miss", async () => {
    const s = createSession();
    const input = mockInputWithMessages([{ role: "user", info: { role: "user" } }]);
    const model1 = await resolveSessionModel("sid", input, s, () => {});
    expect(model1).toBeUndefined();
    // second call within TTL uses negative cache — no second API hit
    const model2 = await resolveSessionModel("sid", input, s, () => {});
    expect(model2).toBeUndefined();
    expect(input.client.session.messages).toHaveBeenCalledTimes(1);
  });

  it("returns undefined on API failure and negatively caches", async () => {
    const s = createSession();
    const input = mockInputWithMessages(new Error("boom"));
    const model = await resolveSessionModel("sid", input, s, () => {});
    expect(model).toBeUndefined();
    const model2 = await resolveSessionModel("sid", input, s, () => {});
    expect(model2).toBeUndefined();
    expect(input.client.session.messages).toHaveBeenCalledTimes(1);
  });
});

// ─── withModel ───────────────────────────────────────────────────────────────

describe("withModel", () => {
  it("includes model when present", () => {
    const body = withModel({ providerID: "p", modelID: "m" }, [{ type: "text", text: "x" }]);
    expect(body).toEqual({ model: { providerID: "p", modelID: "m" }, parts: [{ type: "text", text: "x" }] });
  });
  it("omits model when undefined", () => {
    const body = withModel(undefined, [{ type: "text", text: "x" }]);
    expect(body).toEqual({ parts: [{ type: "text", text: "x" }] });
  });
});

// ─── isRetryableProviderError ─────────────────────────────────────────────────

describe("isRetryableProviderError", () => {
  it("skips ProviderAuthError", () => {
    expect(isRetryableProviderError({ name: "ProviderAuthError" })).toBe(false);
  });
  it("skips MessageAbortedError", () => {
    expect(isRetryableProviderError({ name: "MessageAbortedError" })).toBe(false);
  });
  it("skips MessageOutputLengthError", () => {
    expect(isRetryableProviderError({ name: "MessageOutputLengthError" })).toBe(false);
  });
  it("skips explicit isRetryable === false", () => {
    expect(isRetryableProviderError({ name: "APIError", data: { isRetryable: false } })).toBe(false);
  });
  it("skips 4xx other than 408/429", () => {
    expect(isRetryableProviderError({ name: "APIError", data: { statusCode: 400 } })).toBe(false);
    expect(isRetryableProviderError({ name: "APIError", data: { statusCode: 401 } })).toBe(false);
  });
  it("retries 408/429 and 5xx", () => {
    expect(isRetryableProviderError({ name: "APIError", data: { statusCode: 408 } })).toBe(true);
    expect(isRetryableProviderError({ name: "APIError", data: { statusCode: 429 } })).toBe(true);
    expect(isRetryableProviderError({ name: "APIError", data: { statusCode: 503 } })).toBe(true);
  });
  it("retries nested isRetryable true (OpenCode shape)", () => {
    expect(isRetryableProviderError({ name: "APIError", data: { message: "Upstream request failed", isRetryable: true } })).toBe(true);
  });
  it("retries UnknownError and unrecognized errors", () => {
    expect(isRetryableProviderError({ name: "UnknownError", data: { message: "boom" } })).toBe(true);
    expect(isRetryableProviderError({ name: "SomeWeirdError" })).toBe(true);
  });
});

// ─── review.sendContinue attaches the resumed model ──────────────────────────

describe("review.sendContinue model preservation", () => {
  function buildReview() {
    const sessions = new Map<string, ReturnType<typeof createSession>>();
    const s = createSession();
    s.needsContinue = true;
    s.continueMessageText = "continue";
    s.lastProviderID = "opencode";
    s.lastModelID = "MiMo";
    sessions.set("sid", s);

    const prompt = vi.fn().mockResolvedValue({ data: {}, error: undefined });
    const messages = vi.fn().mockResolvedValue({ data: [], error: undefined });
    const input = { client: { session: { prompt, messages } } } as unknown as ReviewDeps["input"];
    const deps: ReviewDeps = {
      config: {
        reviewMessage: "review",
        reviewWithoutTestsMessage: "review",
        showToasts: false,
        shortContinueMessage: "continue",
        reviewCooldownMs: 60000,
        todoMdPath: "",
      },
      sessions,
      log: vi.fn(),
      input,
      isDisposed: () => false,
      writeStatusFile: vi.fn(),
      isTokenLimitError: () => false,
      forceCompact: vi.fn().mockResolvedValue(false),
    };

    return { review: createReviewModule(deps), s, prompt };
  }

  it("passes the tracked model on injected prompts", async () => {
    const { review, prompt } = buildReview();
    await review.sendContinue("sid");
    expect(prompt).toHaveBeenCalledTimes(1);
    const body = (prompt.mock.calls[0] as unknown[])[0] as { body: { model?: unknown } };
    expect(body.body.model).toEqual({ providerID: "opencode", modelID: "MiMo" });
  });

  it("omits model when none is known", async () => {
    const { review, s, prompt } = buildReview();
    s.lastProviderID = "";
    s.lastModelID = "";
    await review.sendContinue("sid");
    const body = (prompt.mock.calls[0] as unknown[])[0] as { body: { model?: unknown } };
    expect(body.body.model).toBeUndefined();
  });

  it("clears tracked model on failure so retry degrades to default", async () => {
    const { review, s, prompt } = buildReview();
    prompt.mockRejectedValueOnce(new Error("model unavailable"));
    await review.sendContinue("sid");
    expect(s.lastProviderID).toBe("");
    expect(s.lastModelID).toBe("");
  });
});

// ─── handleSessionError: provider error auto-retry ───────────────────────────

function buildErrorCtx() {
  const sessions = new Map<string, ReturnType<typeof createSession>>();
  const s = createSession();
  sessions.set("sid", s);
  const config = {
    showToasts: false,
    shortContinueMessage: "continue {todoMdInstruction}",
    todoMdPath: "",
  } as never;
  const input = {
    client: { tui: { showToast: vi.fn().mockResolvedValue({}) } },
    directory: "/tmp",
  } as never;
  return {
    s,
    config,
    input,
    sessions,
    log: () => {},
    clearTimer: vi.fn(),
    writeStatusFile: vi.fn(),
    compaction: { isTokenLimitError: vi.fn().mockReturnValue(false) },
    review: { sendContinue: vi.fn().mockResolvedValue(undefined) },
    scheduleRecovery: vi.fn(),
  };
}

async function emitProviderError(ctx: ReturnType<typeof buildErrorCtx>, error: unknown) {
  await handleSessionError(ctx as never, "sid", {
    type: "session.error",
    properties: { sessionID: "sid", error },
  } as never);
}

describe("handleSessionError provider-error retry", () => {
  it("arms a continue on a retryable provider error", async () => {
    const ctx = buildErrorCtx();
    await emitProviderError(ctx, { name: "APIError", data: { message: "Upstream request failed", isRetryable: true } });
    expect(ctx.s.needsContinue).toBe(true);
    expect(ctx.s.consecutiveProviderErrors).toBe(1);
    expect(ctx.s.continueMessageText).toContain("continue");
  });

  it("does not arm on a non-retryable (auth) error", async () => {
    const ctx = buildErrorCtx();
    await emitProviderError(ctx, { name: "ProviderAuthError", data: { providerID: "x", message: "bad key" } });
    expect(ctx.s.needsContinue).toBe(false);
    expect(ctx.s.consecutiveProviderErrors).toBe(0);
  });

  it("stops arming once the retry cap is exceeded", async () => {
    const ctx = buildErrorCtx();
    const err = { name: "APIError", data: { message: "Upstream request failed", isRetryable: true } };
    for (let i = 0; i < 3; i++) {
      await emitProviderError(ctx, err);
      expect(ctx.s.needsContinue).toBe(true);
    }
    // 4th attempt exceeds MAX_PROVIDER_ERROR_RETRIES (3): give up, no continue armed
    await emitProviderError(ctx, err);
    expect(ctx.s.consecutiveProviderErrors).toBe(4);
    expect(ctx.s.needsContinue).toBe(false);
  });
});
