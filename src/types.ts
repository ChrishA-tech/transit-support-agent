export interface LineDoc {
  id: string;
  name: string;
  mode: string;
  status: string;
  severity: number;
  reason: string;
  validFrom: string | null;
  validTo: string | null;
  text: string;
}

export interface KnowledgeBase {
  docs: LineDoc[];
  sourceUrl: string;
  retrievedAt: string;
}

export interface Citation {
  lineId: string;
  lineName: string;
  status: string;
  sourceUrl: string;
  retrievedAt: string;
}

export interface AgentReply {
  answer: string;
  action: "answer" | "handover" | "clarify";
  confidence: number;
  citations: Citation[];
  retrieved: { lineId: string; score: number }[];
  latencyMs: number;
  modelUsed: string;
  suggestions: string[];
}
