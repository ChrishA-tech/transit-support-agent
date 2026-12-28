import { isLineWord, retrieve } from "./retrieval.ts";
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

export function formatLondonTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date) + " London time";
}

function groundedAnswer(doc: LineDoc, kb: KnowledgeBase): string {
  const displayName = doc.name.replace(/ line$/i, "");
  const parts = [`The ${displayName} line currently has ${doc.status}.`];
  if (doc.reason) parts.push(doc.reason.replace(/\s+/g, " ").trim());
  if (doc.validTo) parts.push(`This status is valid until ${formatLondonTime(doc.validTo)}.`);
  parts.push(`Source: TfL live line status, retrieved ${formatLondonTime(kb.retrievedAt)}.`);
  return parts.join(" ");
}

const OVERVIEW = /\b(any (delays|disruptions|problems|issues)|which lines|all lines|network|overall|how is the (tube|network)|tube status|line status|disrupted lines)\b/i;

function citationFor(doc: LineDoc, kb: KnowledgeBase) {
  return { lineId: doc.id, lineName: doc.name, status: doc.status, sourceUrl: kb.sourceUrl, retrievedAt: kb.retrievedAt };
}

function overviewAnswer(kb: KnowledgeBase): string {
  const disrupted = kb.docs.filter((d) => d.severity < 10).sort((a, b) => a.severity - b.severity || a.name.localeCompare(b.name));
  const good = kb.docs.length - disrupted.length;
  const head = disrupted.length === 0
    ? `All ${kb.docs.length} lines currently have Good Service.`
    : `${disrupted.length} of ${kb.docs.length} lines are disrupted and ${good} have Good Service. Worst first: ${disrupted.map((d) => `${d.name.replace(/ line$/i, "")} line - ${d.status}`).join("; ")}.`;
  return `${head} Source: TfL live line status, retrieved ${formatLondonTime(kb.retrievedAt)}.`;
}

// Safety comes before everything else. A person in danger must never be shown a line status.
const URGENT = /\b(collaps\w*|unconscious|faint(ed|ing)?|bleeding|injur\w*|hurt|dying|dead|died|heart attack|stroke|seizure|chok\w+|(can'?t|cannot|can not) breathe|breathing|ambulance|emergency|danger\w*|help me|assault\w*|attack\w*|threat\w*|harass\w*|grop\w+|rob(bed|bing)|stab\w*|knife|gun|weapon|fight\w*|being followed|following me|fire|smoke|burning|explosion|bomb|suspicious|unattended|(fell|fallen|falling|someone|person|people|man|woman|child) (on|onto|in|off) (to )?the (track|tracks|line|rails)|on the tracks?|suicid\w*|kill\w*|lost (child|kid|boy|girl)|(child|kid|son|daughter|boy|girl) is (lost|missing)|missing (child|person)|unwell|(feel|feeling) (ill|sick|faint)|999)\b/i;
const URGENT_REPLY =
  "If anyone is hurt or in danger, call 999 now, or tell a member of staff if one is close by. I only have line status and cannot get help to you. For something that is not an emergency, you can text British Transport Police on 61016. I am passing this to a person.";

// The live feed knows one thing: how each line is running now. So a question is answered only when every
// word in it is a line name or part of asking about that. Any other word means the question is about
// something else, and it goes to a person. An unusual wording may be handed over; a wrong topic is not answered.
const STATUS_WORDS = new Set((
  "a about affected all am an and any anything are at be been better bit both can check checking could current currently delay delayed " +
  "delays did disrupted disruption disruptions do does doing down everything expect find fine for from going good " +
  "had happening has have hello hey hi how hows i if im in info information is issue issues it its just know late " +
  "latest let like line lines live london look looking me minor moment morning my network normal normally now of ok " +
  "okay on open operating or other overall part planned please problem problems properly reopened right run running " +
  "service services severe should show slow so some still suspended suspension take tell thank thanks that the there " +
  "this to today tonight train trains travelling tube underground up update updates us using want was we well what " +
  "whats when which why will with working worst would wrong yes yet you closed closure afternoon evening mins tfl status " +
  "s re ve ll t"
).split(" "));
// These words are fine on their own but ask about another time, which the live feed does not cover.
const OTHER_TIME = /\b(was|were|will|did|when|used to|by the time)\b/i;

export function offTopicWords(question: string, docs: LineDoc[]): string[] {
  const names = new Set(docs.flatMap((d) => d.name.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ")).filter(Boolean));
  return question.toLowerCase().replace(/[\u2019']/g, "").replace(/[^a-z0-9]+/g, " ").split(" ").filter(Boolean)
    .filter((w) => !STATUS_WORDS.has(w) && !names.has(w) && !isLineWord(w, names));
}

export async function answerQuestion(
  question: unknown,
  kb: KnowledgeBase,
  llm: LlmAdapter | null = null,
): Promise<AgentReply> {
  const started = Date.now();
  const base = { citations: [], retrieved: [], modelUsed: "deterministic", suggestions: [] as string[] };
  if (typeof question !== "string" || question.trim().length < 3) {
    return { ...base, answer: CLARIFY, action: "clarify", confidence: 0, latencyMs: Date.now() - started };
  }
  if (question.length > 500) {
    return { ...base, answer: "That message is too long for me to process. Please shorten it and name the line you mean.", action: "clarify", confidence: 0, latencyMs: Date.now() - started };
  }
  if (URGENT.test(question)) {
    return { ...base, answer: URGENT_REPLY, action: "handover", confidence: 0, latencyMs: Date.now() - started };
  }
  if (offTopicWords(question, kb.docs).length > 0 || OTHER_TIME.test(question)) {
    return { ...base, answer: HANDOVER, action: "handover", confidence: 0, latencyMs: Date.now() - started };
  }
  const hits = retrieve(question, kb.docs, 5);
  const named = hits.filter((h) => h.nameMatch);
  if (named.length === 0 && OVERVIEW.test(question)) {
    const disrupted = kb.docs.filter((d) => d.severity < 10).sort((a, b) => a.severity - b.severity);
    return {
      ...base,
      retrieved: disrupted.map((d) => ({ lineId: d.id, score: 0 })),
      answer: overviewAnswer(kb),
      action: "answer",
      confidence: 0.95,
      citations: disrupted.map((d) => citationFor(d, kb)),
      latencyMs: Date.now() - started,
      suggestions: disrupted.slice(0, 2).map((d) => `Is the ${d.name} line running well?`),
    };
  }
  const retrieved = hits.map((hit) => ({ lineId: hit.doc.id, score: hit.score }));
  if (hits.length === 0) {
    return { ...base, retrieved, answer: HANDOVER, action: "handover", confidence: 0, latencyMs: Date.now() - started };
  }
  const top = hits[0];
  const second = hits[1];
  // A named line with a clear margin answers directly. Weak or tied retrieval
  // clarifies instead of risking the wrong line.
  if (!top.nameMatch && top.score < 2) {
    return { ...base, retrieved, answer: HANDOVER, action: "handover", confidence: Number((top.score / 12).toFixed(3)), latencyMs: Date.now() - started, suggestions: hits.slice(0, 3).map((h) => `Is the ${h.doc.name} line running well?`) };
  }
  if (second && second.nameMatch) {
    // Two or three named lines: answer each one grounded instead of
    // making the customer repeat the question line by line.
    const lower = question.toLowerCase();
    const chosen = [...named]
      .sort((a, b) => lower.indexOf(a.doc.name.split(" ")[0].toLowerCase()) - lower.indexOf(b.doc.name.split(" ")[0].toLowerCase()))
      .slice(0, 3);
    return {
      ...base,
      retrieved,
      answer: chosen.map((h) => groundedAnswer(h.doc, kb)).join(" "),
      action: "answer",
      confidence: Number(Math.min(0.99, Math.min(...chosen.map((h) => h.score)) / 12).toFixed(3)),
      citations: chosen.map((h) => citationFor(h.doc, kb)),
      latencyMs: Date.now() - started,
    };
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
    citations: [citationFor(top.doc, kb)],
    retrieved,
    latencyMs: Date.now() - started,
    modelUsed,
    suggestions: kb.docs
      .filter((d) => d.id !== top.doc.id && d.severity < 10)
      .sort((a, b) => a.severity - b.severity)
      .slice(0, 2)
      .map((d) => `Is the ${d.name} line running well?`),
  };
}
