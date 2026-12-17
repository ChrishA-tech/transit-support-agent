import { retrieve } from "./retrieval.ts";
import type { AgentReply, KnowledgeBase, LineDoc } from "./types.ts";

export interface LlmAdapter {
  name: string;
  rewrite(prompt: string): Promise<string>;
}

// Optional adapter: only constructed when the operator supplies a key and a
// model name in the environment. Nothing is faked when it is absent, and a
// rewrite is accepted only if it still contains the grounded status text.
export function llmAdapterFromEnv(env: NodeJS.ProcessEnv = process.env): LlmAdapter | null {
  const key = env.LLM_API_KEY;
  const model = env.LLM_MODEL;
  const base = env.LLM_BASE_URL ?? "https://api.openai.com/v1";
  if (!key || !model) return null;
  return {
    name: model,
    async rewrite(prompt: string): Promise<string> {
      const response = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model,
          temperature: 0,
          messages: [
            { role: "system", content: "Rewrite the support answer in a friendly tone. Keep every fact, status and line name exactly as given. Add nothing." },
            { role: "user", content: prompt },
          ],
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`LLM adapter HTTP ${response.status}`);
      const body = (await response.json()) as { choices?: { message?: { content?: string } }[] };
      const text = body.choices?.[0]?.message?.content?.trim();
      if (!text) throw new Error("LLM adapter returned no text");
      return text;
    },
  };
}

const HANDOVER =
  "I cannot answer that from live line status data, so I would hand this conversation to a human agent rather than guess.";
const CLARIFY =
  "Which line do you mean? Name the line, for example the Victoria line, and I will check its live status.";

function groundedAnswer(doc: LineDoc, kb: KnowledgeBase): string {
  const displayName = doc.name.replace(/ line$/i, "");
  const parts = [`The ${displayName} line currently has ${doc.status}.`];
  if (doc.reason) parts.push(doc.reason.replace(/\s+/g, " ").trim());
  if (doc.validTo) parts.push(`This status is valid until ${doc.validTo}.`);
  parts.push(`Source: TfL live line status, retrieved ${kb.retrievedAt}.`);
  return parts.join(" ");
}

export async function answerQuestion(
  question: unknown,
  kb: KnowledgeBase,
  llm: LlmAdapter | null = null,
): Promise<AgentReply> {
  const started = Date.now();
  const base = { citations: [], retrieved: [], modelUsed: "deterministic" };
  if (typeof question !== "string" || question.trim().length < 3) {
    return { ...base, answer: CLARIFY, action: "clarify", confidence: 0, latencyMs: Date.now() - started };
  }
  if (question.length > 500) {
    return { ...base, answer: "That message is too long for me to process. Please shorten it and name the line you mean.", action: "clarify", confidence: 0, latencyMs: Date.now() - started };
  }
  // Intent guard: topics the live status feed cannot answer hand over even
  // when a word happens to match a line name, for example a station name.
  if (/\b(refund|ticket|tickets|fare|fares|station|bicycle|bike|weather|lost property)\b/i.test(question)) {
    return { ...base, answer: HANDOVER, action: "handover", confidence: 0, latencyMs: Date.now() - started };
  }
  const hits = retrieve(question, kb.docs);
  const retrieved = hits.map((hit) => ({ lineId: hit.doc.id, score: hit.score }));
  if (hits.length === 0) {
    return { ...base, retrieved, answer: HANDOVER, action: "handover", confidence: 0, latencyMs: Date.now() - started };
  }
  const top = hits[0];
  const second = hits[1];
  // A named line with a clear margin answers directly. Weak or tied retrieval
  // clarifies instead of risking the wrong line.
  if (!top.nameMatch && top.score < 2) {
    return { ...base, retrieved, answer: HANDOVER, action: "handover", confidence: Number((top.score / 12).toFixed(3)), latencyMs: Date.now() - started };
  }
  if (second && second.nameMatch) {
    const names = hits.filter((h) => h.nameMatch).map((h) => h.doc.name).join(" and ");
    return { ...base, retrieved, answer: `You mentioned ${names}. Which one should I check first?`, action: "clarify", confidence: 0.5, latencyMs: Date.now() - started };
  }
  const confidence = Number(Math.min(0.99, top.score / 12).toFixed(3));
  let answer = groundedAnswer(top.doc, kb);
  let modelUsed = "deterministic";
  if (llm) {
    try {
      const rewritten = await llm.rewrite(answer);
      if (rewritten.includes(top.doc.status) && rewritten.includes(top.doc.name)) {
        answer = rewritten;
        modelUsed = llm.name;
      }
    } catch {
      // Adapter failure falls back to the grounded deterministic answer.
    }
  }
  return {
    answer,
    action: "answer",
    confidence,
    citations: [{ lineId: top.doc.id, lineName: top.doc.name, status: top.doc.status, sourceUrl: kb.sourceUrl, retrievedAt: kb.retrievedAt }],
    retrieved,
    latencyMs: Date.now() - started,
    modelUsed,
  };
}
