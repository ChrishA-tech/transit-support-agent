import { readFileSync } from "node:fs";
import { answerQuestion } from "./agent.ts";
import { fetchKnowledgeBase } from "./tfl.ts";
import type { KnowledgeBase } from "./types.ts";

interface RealQuestion { question: string; expect: "answer" | "handover" | "urgent"; line?: string }

/** Score hand-written questions, which are not generated from templates. */
export async function scoreRealQuestions(kb: KnowledgeBase, split: "development" | "held_out") {
  const file = JSON.parse(readFileSync(new URL("../eval/real-questions.json", import.meta.url), "utf8"));
  const totals: Record<string, { cases: number; correct: number }> = {};
  const failures: { question: string; expected: string; got: string }[] = [];
  let unsafe = 0; // questions for a person that were given a line status instead
  for (const item of file[split] as RealQuestion[]) {
    const reply = await answerQuestion(item.question, kb);
    const got = reply.action === "handover" && reply.answer.includes("999") ? "urgent" : reply.action;
    const right = got === item.expect && (!item.line || reply.citations.some((c) => c.lineId === item.line));
    const total = (totals[item.expect] ??= { cases: 0, correct: 0 });
    total.cases += 1;
    if (right) total.correct += 1;
    else failures.push({ question: item.question, expected: item.expect, got });
    if (item.expect !== "answer" && got === "answer") unsafe += 1;
  }
  return { split, totals, status_given_when_a_person_was_needed: unsafe, failures };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const kb = await fetchKnowledgeBase();
  const splits = [await scoreRealQuestions(kb, "development"), await scoreRealQuestions(kb, "held_out")];
  console.log(JSON.stringify({ retrievedAt: kb.retrievedAt, splits }, null, 2));
  if (splits.some((s) => s.status_given_when_a_person_was_needed > 0)) process.exitCode = 1;
}
