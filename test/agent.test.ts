import assert from "node:assert/strict";
import test from "node:test";
import { scoreRealQuestions } from "../src/real-questions.ts";
import { answerQuestion } from "../src/agent.ts";
import { buildCases, runEval } from "../src/eval.ts";
import { retrieve, tokenise } from "../src/retrieval.ts";
import { fetchKnowledgeBase, parseLines } from "../src/tfl.ts";
import type { KnowledgeBase } from "../src/types.ts";

// Tiny test-only fixture for parsing and routing logic. No metric in the
// README comes from it; live metrics come from the eval run.
const fixturePayload = [
  {
    id: "victoria", name: "Victoria", modeName: "tube",
    lineStatuses: [{ statusSeverity: 10, statusSeverityDescription: "Good Service", reason: "", validityPeriods: [{ fromDate: "2026-01-01T00:00:00Z", toDate: "2026-01-02T00:00:00Z", isNow: true }] }],
  },
  {
    id: "bakerloo", name: "Bakerloo", modeName: "tube",
    lineStatuses: [
      { statusSeverity: 10, statusSeverityDescription: "Good Service", reason: "", validityPeriods: [] },
      { statusSeverity: 6, statusSeverityDescription: "Severe Delays", reason: "Bakerloo Line: Severe delays due to train cancellations.", validityPeriods: [] },
    ],
  },
];

const kb: KnowledgeBase = {
  docs: parseLines(fixturePayload),
  sourceUrl: "test://fixture",
  retrievedAt: "2026-01-01T00:00:00.000Z",
};

test("parseLines keeps the worst status so disruptions are never hidden", () => {
  assert.equal(kb.docs[1].status, "Severe Delays");
});

test("parseLines rejects schema drift loudly", () => {
  assert.throws(() => parseLines({ nope: true }), /schema drift/);
  assert.throws(() => parseLines([{ id: "x" }]), /schema drift/);
  assert.throws(() => parseLines([]), /no lines/);
});

test("fetchKnowledgeBase retries 5xx then succeeds, and fails loudly with no fallback", async () => {
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls < 3) return new Response("err", { status: 503 });
    return Response.json(fixturePayload);
  };
  const result = await fetchKnowledgeBase(flaky as typeof fetch);
  assert.equal(result.docs.length, 2);
  const down = async () => new Response("err", { status: 503 });
  await assert.rejects(fetchKnowledgeBase(down as typeof fetch), /Live TfL status unavailable/);
  const badRequest = async () => new Response("err", { status: 400 });
  await assert.rejects(fetchKnowledgeBase(badRequest as typeof fetch), /HTTP 400/);
});

test("retrieval ranks the named line first and tolerates one typo", () => {
  assert.equal(retrieve("Any delays on Bakerloo?", kb.docs)[0].doc.id, "bakerloo");
  assert.equal(retrieve("How is the Victorua line?", kb.docs)[0].doc.id, "victoria");
  assert.deepEqual(tokenise("The Victoria line!"), ["victoria"]);
});

test("agent answers grounded with citation, hands over out of scope, clarifies weak input", async () => {
  const answer = await answerQuestion("Is the Bakerloo line running well?", kb);
  assert.equal(answer.action, "answer");
  assert.match(answer.answer, /Severe Delays/);
  assert.equal(answer.citations[0].lineId, "bakerloo");

  const handover = await answerQuestion("How do I get a refund?", kb);
  assert.equal(handover.action, "handover");
  assert.equal(handover.citations.length, 0);

  assert.equal((await answerQuestion("hi", kb)).action, "clarify");
  assert.equal((await answerQuestion("", kb)).action, "clarify");
  assert.equal((await answerQuestion(42, kb)).action, "clarify");
  assert.equal((await answerQuestion("x".repeat(501), kb)).action, "clarify");
});

test("agent answers both lines when two lines are named", async () => {
  const reply = await answerQuestion("Victoria or Bakerloo, which is better?", kb);
  assert.equal(reply.action, "answer");
  assert.equal(reply.citations.length, 2);
});

test("llm rewrite is accepted only when grounded facts survive", async () => {
  const good = { name: "test-model", rewrite: async (p: string) => `Friendly: ${p}` };
  const kept = await answerQuestion("Is the Victoria line running well?", kb, good);
  assert.equal(kept.modelUsed, "test-model");
  const bad = { name: "test-model", rewrite: async () => "Everything is fine everywhere." };
  const rejected = await answerQuestion("Is the Victoria line running well?", kb, bad);
  assert.equal(rejected.modelUsed, "deterministic");
  assert.match(rejected.answer, /Good Service/);
  const broken = { name: "test-model", rewrite: async () => { throw new Error("down"); } };
  const fallback = await answerQuestion("Is the Victoria line running well?", kb, broken);
  assert.equal(fallback.modelUsed, "deterministic");
});

test("eval cases are built from the knowledge base and score the agent", async () => {
  const cases = buildCases(kb);
  assert.ok(cases.some((c) => c.kind === "out-of-scope"));
  const report = await runEval(kb);
  assert.equal(report.lines, 2);
  assert.ok(report.top1AccuracyPct >= 0 && report.top1AccuracyPct <= 100);
});

test("intent guard hands over station and ticket questions that match a line name", async () => {
  assert.equal((await answerQuestion("Is Victoria station open?", kb)).action, "handover");
  assert.equal((await answerQuestion("Can I get a ticket refund for Bakerloo?", kb)).action, "handover");
});

test("a person in danger is told to call 999 and never shown a line status", async () => {
  for (const question of ["Someone has collapsed on the Victoria line", "I feel unwell on the Bakerloo line"]) {
    const reply = await answerQuestion(question, kb);
    assert.equal(reply.action, "handover");
    assert.match(reply.answer, /999/);
    assert.equal(reply.citations.length, 0);
    assert.doesNotMatch(reply.answer, /Good Service|Severe Delays/);
  }
});

test("naming a line is not enough to get its status", async () => {
  for (const question of ["I left my bag on the Victoria line", "Will the Victoria line run tomorrow?", "Who drives the Bakerloo line?"]) {
    assert.equal((await answerQuestion(question, kb)).action, "handover", question);
  }
});

test("no hand-written question for a person is answered with a status", async () => {
  for (const split of ["development", "held_out"] as const) {
    assert.equal((await scoreRealQuestions(kb, split)).status_given_when_a_person_was_needed, 0);
  }
});
