// Typed API client for the transit support UI.
//
// Every response from the server is validated at runtime before the UI
// trusts it. A malformed payload, a non-JSON body, an HTTP error and a
// network failure each become a named ApiError, so the UI can show a plain
// message and never render a guessed status.

export interface LineSummary {
  id: string;
  name: string;
  mode: string;
  status: string;
  severity: number;
  reason?: string;
  validTo?: string | null;
}

export interface LinesResponse {
  sourceUrl: string;
  retrievedAt: string;
  lines: LineSummary[];
}

export type AgentAction = "answer" | "handover" | "clarify";

export interface Citation {
  lineId: string;
  lineName: string;
  status: string;
  sourceUrl: string;
  retrievedAt: string;
}

export interface RetrievedLine {
  lineId: string;
  score: number;
}

export interface ChatResponse {
  answer: string;
  action: AgentAction;
  confidence: number;
  latencyMs: number;
  modelUsed: string;
  suggestions: string[];
  citations: Citation[];
  retrieved: RetrievedLine[];
}

export type ApiErrorCode =
  | "network"
  | "timeout"
  | "http"
  | "invalid-json"
  | "invalid-shape";

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number | null;

  constructor(code: ApiErrorCode, message: string, status: number | null = null) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: FetchFn = (input, init) => fetch(input, init);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function parseLineSummary(value: unknown): LineSummary {
  if (!isRecord(value)) throw new ApiError("invalid-shape", "Line entry is not an object");
  const { id, name, mode, status, severity, reason, validTo } = value;
  if (
    typeof id !== "string" || id === "" ||
    typeof name !== "string" || name === "" ||
    typeof mode !== "string" || mode === "" ||
    typeof status !== "string" || status === "" ||
    !isFiniteNumber(severity)
  ) {
    throw new ApiError("invalid-shape", "Line entry is missing required fields");
  }
  return { id, name, mode, status, severity, reason: typeof reason === "string" ? reason : "", validTo: typeof validTo === "string" ? validTo : null };
}

export function parseLinesResponse(value: unknown): LinesResponse {
  if (!isRecord(value)) throw new ApiError("invalid-shape", "Lines response is not an object");
  const { sourceUrl, retrievedAt, lines } = value;
  if (typeof sourceUrl !== "string" || typeof retrievedAt !== "string" || !Array.isArray(lines)) {
    throw new ApiError("invalid-shape", "Lines response is missing source, retrieval time or lines");
  }
  return { sourceUrl, retrievedAt, lines: lines.map(parseLineSummary) };
}

function parseCitation(value: unknown): Citation {
  if (!isRecord(value)) throw new ApiError("invalid-shape", "Citation is not an object");
  const { lineId, lineName, status, sourceUrl, retrievedAt } = value;
  if (
    typeof lineId !== "string" || typeof lineName !== "string" || typeof status !== "string" ||
    typeof sourceUrl !== "string" || !sourceUrl.startsWith("https://") || typeof retrievedAt !== "string"
  ) {
    throw new ApiError("invalid-shape", "Citation is missing its line, status, https source or time");
  }
  return { lineId, lineName, status, sourceUrl, retrievedAt };
}

function parseRetrieved(value: unknown): RetrievedLine {
  if (!isRecord(value) || typeof value.lineId !== "string" || !isFiniteNumber(value.score)) {
    throw new ApiError("invalid-shape", "Retrieved line is missing its id or score");
  }
  return { lineId: value.lineId, score: value.score };
}

export function parseChatResponse(value: unknown): ChatResponse {
  if (!isRecord(value)) throw new ApiError("invalid-shape", "Chat response is not an object");
  const { answer, action, confidence, latencyMs, modelUsed, suggestions, citations, retrieved } = value;
  if (
    typeof answer !== "string" || answer === "" ||
    (action !== "answer" && action !== "handover" && action !== "clarify") ||
    !isFiniteNumber(confidence) || confidence < 0 || confidence > 1 ||
    !isFiniteNumber(latencyMs) || latencyMs < 0 ||
    typeof modelUsed !== "string"
  ) {
    throw new ApiError("invalid-shape", "Chat response is missing required fields");
  }
  if (suggestions !== undefined && (!Array.isArray(suggestions) || suggestions.some((x) => typeof x !== "string"))) {
    throw new ApiError("invalid-shape", "Chat suggestions must be strings");
  }
  if (!Array.isArray(citations) || !Array.isArray(retrieved)) {
    throw new ApiError("invalid-shape", "Chat response is missing its citations or retrieved lines");
  }
  if (action === "answer" && citations.length === 0 && retrieved.length > 0) {
    throw new ApiError("invalid-shape", "An answer about named lines arrived without a citation");
  }
  return {
    answer, action, confidence, latencyMs, modelUsed,
    suggestions: (suggestions as string[] | undefined) ?? [],
    citations: citations.map(parseCitation),
    retrieved: retrieved.map(parseRetrieved),
  };
}

async function requestJson(
  fetchFn: FetchFn,
  path: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetchFn(path, { ...init, signal: controller.signal });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new ApiError("timeout", `Request to ${path} timed out after ${timeoutMs} ms`);
    }
    const detail = error instanceof Error ? error.message : "unknown network failure";
    throw new ApiError("network", `Could not reach the server: ${detail}`);
  } finally {
    clearTimeout(timer);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ApiError("invalid-json", `Server returned a non-JSON response (HTTP ${response.status})`, response.status);
  }
  if (!response.ok) {
    const message =
      isRecord(body) && typeof body.error === "string" && body.error !== ""
        ? body.error
        : `HTTP ${response.status}`;
    throw new ApiError("http", message, response.status);
  }
  return body;
}

export interface ApiClientOptions {
  fetchFn?: FetchFn;
  timeoutMs?: number;
}

export function createApiClient(options: ApiClientOptions = {}) {
  const fetchFn = options.fetchFn ?? defaultFetch;
  const timeoutMs = options.timeoutMs ?? 15000;
  return {
    async fetchLines(): Promise<LinesResponse> {
      return parseLinesResponse(await requestJson(fetchFn, "/api/lines", { method: "GET" }, timeoutMs));
    },
    async postChat(question: string): Promise<ChatResponse> {
      const trimmed = question.trim();
      if (trimmed === "") throw new ApiError("invalid-shape", "Question must not be empty");
      if (trimmed.length > 500) throw new ApiError("invalid-shape", "Question must be 500 characters or fewer");
      return parseChatResponse(
        await requestJson(
          fetchFn,
          "/api/chat",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ question: trimmed }),
          },
          timeoutMs,
        ),
      );
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
