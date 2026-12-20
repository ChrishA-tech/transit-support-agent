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
  cases.push({ question: "Any delays today?", expectLineId: null, expectAction: "answer", kind: "overview" });
  cases.push({ question: "Which lines are disrupted?", expectLineId: null, expectAction: "answer", kind: "overview" });
  if (kb.docs.length >= 2) {
    cases.push({
      question: `${kb.docs[0].name} or ${kb.docs[1].name}, how are both running?`,
      expectLineId: kb.docs[0].id, expectAction: "answer", kind: "multi-line",
    });
  }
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
  let correctHandover = 0;
  let missedHandover = 0;
  let unnecessaryHandover = 0;
  const latencies: number[] = [];
  const byKind = new Map<string, { cases: number; correct: number }>();
  for (const testCase of cases) {
    const reply = await answerQuestion(testCase.question, kb);
    latencies.push(reply.latencyMs);
    const bucket = byKind.get(testCase.kind) ?? { cases: 0, correct: 0 };
    bucket.cases += 1;
    const kindCorrect = testCase.expectAction === "answer"
      ? reply.action === "answer" &&
        (testCase.expectLineId === null || reply.citations.some((c) => c.lineId === testCase.expectLineId))
      : reply.action === testCase.expectAction;
    if (kindCorrect) bucket.correct += 1;
    byKind.set(testCase.kind, bucket);
    if (testCase.expectAction === "answer") {
      answerable += 1;
      const hit = reply.action === "answer" &&
        (testCase.expectLineId === null || reply.retrieved[0]?.lineId === testCase.expectLineId ||
          reply.citations.some((c) => c.lineId === testCase.expectLineId));
      if (hit) top1 += 1;
      const doc = kb.docs.find((d) => d.id === testCase.expectLineId);
      if (testCase.expectLineId === null) {
        if (reply.answer.includes("Source: TfL live line status")) grounded += 1;
      } else if (doc && reply.answer.includes(doc.status) && reply.citations.length >= 1) grounded += 1;
      if (reply.action === "handover") unnecessaryHandover += 1;
      if (!hit) failures.push({ question: testCase.question, kind: testCase.kind, expected: String(testCase.expectLineId), got: `${reply.action}:${reply.retrieved[0]?.lineId ?? "none"}` });
    } else {
      handoverTotal += 1;
      if (testCase.expectAction === "handover" && reply.action === "handover") correctHandover += 1;
      if (testCase.expectAction === "handover" && reply.action !== "handover") missedHandover += 1;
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
    nonAnswerAccuracyPct: pct(handoverCorrect, handoverTotal), // handover plus clarify cases, kept only for continuity; quote the split below
    handover: {
      correctHandover: { count: correctHandover, cases: cases.filter((c) => c.expectAction === "handover").length, pct: pct(correctHandover, cases.filter((c) => c.expectAction === "handover").length) },
      missedHandover: { count: missedHandover, cases: cases.filter((c) => c.expectAction === "handover").length, pct: pct(missedHandover, cases.filter((c) => c.expectAction === "handover").length) },
      unnecessaryHandover: { count: unnecessaryHandover, cases: answerable, pct: pct(unnecessaryHandover, answerable) },
      note: "Correct handover is out-of-scope cases handed over. Unnecessary handover is answerable cases handed over instead of answered. Clarify cases are excluded from both. Cases are generated from the live feed, so this is not a human-labelled held-out set.",
    },
    latencyP50Ms: latencies[Math.floor(latencies.length / 2)] ?? 0,
    latencyMaxMs: latencies[latencies.length - 1] ?? 0,
    failures,
    byKind: Object.fromEntries(
      [...byKind.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([kind, v]) => [
        kind,
        { cases: v.cases, correct: v.correct, accuracyPct: pct(v.correct, v.cases) },
      ]),
    ),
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
