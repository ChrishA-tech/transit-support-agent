import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/server.ts";

async function withServer(fn: (base: string) => Promise<void>) {
  const server = createApp();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

test("health, unknown route and invalid chat input return structured errors", async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    const wrongMethod = await fetch(`${base}/api/chat`, { method: "GET" });
    assert.equal(wrongMethod.status, 405);
    assert.equal((await wrongMethod.json()).code, "method_not_allowed");

    const malformed = await fetch(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    assert.equal(malformed.status, 400);

    const empty = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "  " }),
    });
    assert.equal(empty.status, 422);
    assert.equal((await empty.json()).code, "invalid_question");

    const tooLong = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "x".repeat(501) }),
    });
    assert.equal(tooLong.status, 422);
    assert.equal((await tooLong.json()).code, "question_too_long");

    const tooLarge = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "x".repeat(20000) }),
    });
    assert.equal(tooLarge.status, 413);
  });
});
