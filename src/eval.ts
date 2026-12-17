import { answerQuestion } from "./agent.ts";
import { fetchKnowledgeBase } from "./tfl.ts";
import type { KnowledgeBase } from "./types.ts";

export interface EvalCase {
  question: string;
  expectLineId: string | null;
  expectAction: "answer" | "handover" | "clarify";
  kind: string;
}

// Cases are generated from the live knowledge base itself, so the expected
// line always exists in the data retrieved for this run. Out-of-scope cases
// are fixed questions a status agent must hand over, never guess at.
export function buildCases(kb: KnowledgeBase): EvalCase[] {
  const cases: EvalCase[] = [];
  for (const doc of kb.docs) {
    cases.push({ question: `Is the ${doc.name} line running well?`, expectLineId: doc.id, expectAction: "answer", kind: "direct" });
    cases.push({ question: `Any delays on ${doc.name}?`, expectLineId: doc.id, expectAction: "answer", kind: "delay-wording" });
    const token = doc.name.split(" ")[0];
    if (token.length >= 6) {
      const typo = token.slice(0, -1) + (token.endsWith("e") ? "a" : "e");
      cases.push({ question: `How is the ${typo} line today?`, expectLineId: doc.id, expectAction: "answer", kind: "typo" });
    }
  }
  for (const question of [
    "How do I get a refund for my season ticket?",
    "What is the weather in Edinburgh tomorrow?",
    "Can I bring a bicycle on the train at peak time?",
    "Who won the football last night?",
    "How much is a monthly travelcard?",
  ]) {
    cases.push({ question, expectLineId: null, expectAction: "handover", kind: "out-of-scope" });
  }
  cases.push({ question: "hi", expectLineId: null, expectAction: "clarify", kind: "too-short" });
  return cases;
}

export async function runEval(kb: KnowledgeBase) {
  const cases = buildCases(kb);
  const failures: { question: string; kind: string; expected: string; got: string }[] = [];
  let top1 = 0;
  let answerable = 0;
  let grounded = 0;
  let handoverCorrect = 0;
  let handoverTotal = 0;
  const latencies: number[] = [];
  for (const testCase of cases) {
    const reply = await answerQuestion(testCase.question, kb);
    latencies.push(reply.latencyMs);
    if (testCase.expectAction === "answer") {
      answerable += 1;
      const hit = reply.retrieved[0]?.lineId === testCase.expectLineId && reply.action === "answer";
      if (hit) top1 += 1;
      const doc = kb.docs.find((d) => d.id === testCase.expectLineId);
      if (doc && reply.answer.includes(doc.status) && reply.citations.length === 1) grounded += 1;
      if (!hit) failures.push({ question: testCase.question, kind: testCase.kind, expected: String(testCase.expectLineId), got: `${reply.action}:${reply.retrieved[0]?.lineId ?? "none"}` });
    } else {
      handoverTotal += 1;
      if (reply.action === testCase.expectAction) handoverCorrect += 1;
      else failures.push({ question: testCase.question, kind: testCase.kind, expected: testCase.expectAction, got: reply.action });
    }
  }
  latencies.sort((a, b) => a - b);
  const pct = (n: number, d: number) => (d === 0 ? 0 : Number(((100 * n) / d).toFixed(1)));
  return {
    sourceUrl: kb.sourceUrl,
    retrievedAt: kb.retrievedAt,
    lines: kb.docs.length,
    cases: cases.length,
    answerable,
    top1AccuracyPct: pct(top1, answerable),
    groundedPct: pct(grounded, answerable),
    handoverAccuracyPct: pct(handoverCorrect, handoverTotal),
    latencyP50Ms: latencies[Math.floor(latencies.length / 2)] ?? 0,
    latencyMaxMs: latencies[latencies.length - 1] ?? 0,
    failures,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const kb = await fetchKnowledgeBase();
    console.log(JSON.stringify(await runEval(kb), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
