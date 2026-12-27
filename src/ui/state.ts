// Pure chat state for the transit support UI.
//
// Keeping the state transitions in a reducer with no React or fetch
// dependency means every transition, including the error path, is unit
// tested directly. The component layer only renders this state.

import type { AgentAction, ChatResponse, Citation, LineSummary, RetrievedLine } from "./api.ts";

export type MessageRole = "customer" | "agent" | "error";

export interface Evidence {
  action: AgentAction;
  confidence: number;
  modelUsed: string;
  citations: Citation[];
  retrieved: RetrievedLine[];
}

export interface ChatMessage {
  id: number;
  role: MessageRole;
  text: string;
  meta?: string;
  suggestions?: string[];
  evidence?: Evidence;
}

export type SeverityTone = "good" | "minor" | "severe" | "closed";

export function severityTone(line: Pick<LineSummary, "severity" | "status">): SeverityTone {
  if (/closed|suspended|no service/i.test(line.status) || line.severity <= 2) return "closed";
  if (line.severity >= 10) return "good";
  if (line.severity >= 8) return "minor";
  return "severe";
}

export function summariseLines(lines: LineSummary[]) {
  const disrupted = lines.filter((l) => severityTone(l) !== "good");
  return { total: lines.length, good: lines.length - disrupted.length, disrupted: disrupted.length };
}

export function filterLines(lines: LineSummary[], query: string): LineSummary[] {
  const q = query.trim().toLowerCase();
  const sorted = [...lines].sort((a, b) => a.severity - b.severity || a.name.localeCompare(b.name));
  if (!q) return sorted;
  return sorted.filter((l) => `${l.name} ${l.mode} ${l.status}`.toLowerCase().includes(q));
}

export function formatRetrievedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date) + " London time";
}

export interface ChatState {
  messages: ChatMessage[];
  input: string;
  busy: boolean;
  nextId: number;
}

export type ChatAction =
  | { type: "input-changed"; value: string }
  | { type: "send-started"; question: string }
  | { type: "send-succeeded"; reply: ChatResponse }
  | { type: "send-failed"; message: string };

export const GREETING =
  "Hello. Ask me about any line and I will check its live status before answering.";

const DECISIONS: Record<AgentAction, string> = {
  answer: "Answered, because the live feed names the line and gives its status.",
  clarify: "Asked for more detail, because the question does not name one line clearly.",
  handover: "Handed over, because the live feed cannot answer this question.",
};

export function explainDecision(evidence: Evidence): string {
  return DECISIONS[evidence.action];
}

/** Notes for the person taking over, so the customer does not have to repeat themselves. */
export function handoverSummary(messages: ChatMessage[], at: string): string {
  const lines = [`Handover from Transit Support, ${formatRetrievedAt(at)}`, ""];
  for (const message of messages) {
    if (message.id === 0 || message.role === "error") continue;
    lines.push(`${message.role === "customer" ? "Customer" : "Assistant"}: ${message.text}`);
  }
  return lines.join("\n");
}

export function initialChatState(): ChatState {
  return {
    messages: [{ id: 0, role: "agent", text: GREETING }],
    input: "",
    busy: false,
    nextId: 1,
  };
}

export function canSend(state: ChatState): boolean {
  return !state.busy && state.input.trim() !== "" && state.input.trim().length <= 500;
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "input-changed":
      return { ...state, input: action.value };
    case "send-started": {
      const question = action.question.trim();
      if (state.busy || question === "") return state;
      return {
        messages: [...state.messages, { id: state.nextId, role: "customer", text: question }],
        input: "",
        busy: true,
        nextId: state.nextId + 1,
      };
    }
    case "send-succeeded": {
      if (!state.busy) return state;
      const { reply } = action;
      return {
        ...state,
        busy: false,
        nextId: state.nextId + 1,
        messages: [
          ...state.messages,
          {
            id: state.nextId,
            role: "agent",
            text: reply.answer,
            meta: `${reply.action} - confidence ${reply.confidence} - ${reply.latencyMs} ms`,
            suggestions: reply.suggestions,
            evidence: {
              action: reply.action,
              confidence: reply.confidence,
              modelUsed: reply.modelUsed,
              citations: reply.citations,
              retrieved: reply.retrieved,
            },
          },
        ],
      };
    }
    case "send-failed": {
      if (!state.busy) return state;
      return {
        ...state,
        busy: false,
        nextId: state.nextId + 1,
        messages: [
          ...state.messages,
          {
            id: state.nextId,
            role: "error",
            text: `Sorry, something went wrong: ${action.message}. Please try again.`,
          },
        ],
      };
    }
  }
}
