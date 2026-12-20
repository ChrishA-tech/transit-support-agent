import assert from "node:assert/strict";
import test from "node:test";
import {
  ApiError,
  createApiClient,
  parseChatResponse,
  parseLinesResponse,
} from "../src/ui/api.ts";
import { canSend, chatReducer, initialChatState } from "../src/ui/state.ts";

// Test-only fixtures. No metric or status claim comes from these values.
const linesBody = {
  sourceUrl: "https://example.invalid/lines",
  retrievedAt: "2026-12-20T00:00:00Z",
  lines: [{ id: "victoria", name: "Victoria", mode: "tube", status: "Good Service", severity: 10 }],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("parseLinesResponse accepts a well-formed payload and rejects drift", () => {
  assert.equal(parseLinesResponse(linesBody).lines[0].name, "Victoria");
  assert.throws(() => parseLinesResponse({ lines: [] }), ApiError);
  assert.throws(
    () => parseLinesResponse({ ...linesBody, lines: [{ id: "x" }] }),
    (error: unknown) => error instanceof ApiError && error.code === "invalid-shape",
  );
  assert.throws(() => parseLinesResponse(null), ApiError);
});

test("parseChatResponse validates action, confidence and latency", () => {
  const ok = parseChatResponse({
    answer: "Good Service",
    action: "answer",
    confidence: 0.9,
    latencyMs: 3,
    modelUsed: "deterministic",
  });
  assert.equal(ok.action, "answer");
  assert.throws(
    () => parseChatResponse({ answer: "x", action: "guess", confidence: 0.5, latencyMs: 1, modelUsed: "m" }),
    ApiError,
  );
  assert.throws(
    () => parseChatResponse({ answer: "x", action: "answer", confidence: 2, latencyMs: 1, modelUsed: "m" }),
    ApiError,
  );
});

test("api client maps HTTP, network and non-JSON failures to named errors", async () => {
  const httpClient = createApiClient({
    fetchFn: async () => jsonResponse({ error: "Upstream down", code: "upstream_unavailable" }, 502),
  });
  await assert.rejects(httpClient.fetchLines(), (error: unknown) => {
    return error instanceof ApiError && error.code === "http" && error.status === 502 && error.message === "Upstream down";
  });

  const networkClient = createApiClient({
    fetchFn: async () => {
      throw new Error("socket closed");
    },
  });
  await assert.rejects(
    networkClient.fetchLines(),
    (error: unknown) => error instanceof ApiError && error.code === "network",
  );

  const htmlClient = createApiClient({
    fetchFn: async () => new Response("<html>nope</html>", { status: 200 }),
  });
  await assert.rejects(
    htmlClient.fetchLines(),
    (error: unknown) => error instanceof ApiError && error.code === "invalid-json",
  );
});

test("api client trims the question and rejects empty or over-long input before fetch", async () => {
  let sentBody = "";
  const client = createApiClient({
    fetchFn: async (_input, init) => {
      sentBody = String(init?.body ?? "");
      return jsonResponse({
        answer: "ok",
        action: "clarify",
        confidence: 0,
        latencyMs: 1,
        modelUsed: "deterministic",
      });
    },
  });
  await client.postChat("  Victoria line?  ");
  assert.deepEqual(JSON.parse(sentBody), { question: "Victoria line?" });
  await assert.rejects(client.postChat("   "), ApiError);
  await assert.rejects(client.postChat("x".repeat(501)), ApiError);
});

test("chat reducer covers send, success, failure and double-send guard", () => {
  let state = initialChatState();
  assert.equal(canSend(state), false);
  state = chatReducer(state, { type: "input-changed", value: "Victoria?" });
  assert.equal(canSend(state), true);

  state = chatReducer(state, { type: "send-started", question: " Victoria? " });
  assert.equal(state.busy, true);
  assert.equal(state.input, "");
  assert.equal(state.messages.at(-1)?.text, "Victoria?");
  assert.equal(canSend(state), false);

  const duringBusy = chatReducer(state, { type: "send-started", question: "again" });
  assert.equal(duringBusy, state);

  state = chatReducer(state, {
    type: "send-succeeded",
    reply: { answer: "Good Service", action: "answer", confidence: 0.9, latencyMs: 2, modelUsed: "deterministic", suggestions: [] },
  });
  assert.equal(state.busy, false);
  assert.equal(state.messages.at(-1)?.role, "agent");
  assert.match(state.messages.at(-1)?.meta ?? "", /confidence 0\.9/);

  state = chatReducer(state, { type: "send-started", question: "Northern?" });
  state = chatReducer(state, { type: "send-failed", message: "Upstream down" });
  assert.equal(state.busy, false);
  assert.equal(state.messages.at(-1)?.role, "error");
  assert.match(state.messages.at(-1)?.text ?? "", /Upstream down/);

  const ids = state.messages.map((message) => message.id);
  assert.equal(new Set(ids).size, ids.length);
});
