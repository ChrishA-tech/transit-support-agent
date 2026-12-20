import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { answerQuestion, llmAdapterFromEnv, type LlmAdapter } from "./agent.ts";
import { fetchKnowledgeBase } from "./tfl.ts";
import type { KnowledgeBase } from "./types.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_MS = 60_000;
let cache: { kb: KnowledgeBase; at: number } | null = null;
let pending: Promise<KnowledgeBase> | null = null;

// Singleflight cache: concurrent callers share one upstream fetch instead of
// stampeding TfL, and a failed fetch is never cached as if it were data.
export async function getKnowledgeBase(
  now = Date.now(),
  fetchFn: () => Promise<KnowledgeBase> = fetchKnowledgeBase,
): Promise<KnowledgeBase> {
  if (cache && now - cache.at < CACHE_MS) return cache.kb;
  if (pending) return pending;
  pending = fetchFn()
    .then((kb) => {
      cache = { kb, at: now };
      return kb;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

export interface AppOptions {
  getKb?: () => Promise<KnowledgeBase>;
  llm?: LlmAdapter | null;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
}

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
};

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...SECURITY_HEADERS,
    ...extra,
  });
  res.end(JSON.stringify(body));
}

function sendError(res: ServerResponse, status: number, code: string, error: string, extra: Record<string, string> = {}): void {
  sendJson(res, status, { error, code }, extra);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 16_384) throw new Error("body-too-large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

export function createApp(options: AppOptions = {}) {
  const getKb = options.getKb ?? (() => getKnowledgeBase());
  const llm = options.llm === undefined ? llmAdapterFromEnv() : options.llm;
  const rateMax = options.rateLimitMax ?? 60;
  const rateWindow = options.rateLimitWindowMs ?? 60_000;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const hits = new Map<string, number[]>();

  function rateLimited(key: string): number | null {
    const at = now();
    const recent = (hits.get(key) ?? []).filter((t) => at - t < rateWindow);
    if (recent.length >= rateMax) {
      hits.set(key, recent);
      return Math.max(1, Math.ceil((rateWindow - (at - recent[0])) / 1000));
    }
    recent.push(at);
    hits.set(key, recent);
    if (hits.size > 10_000) hits.clear();
    return null;
  }

  return createServer(async (req, res) => {
    const started = now();
    const requestId = randomUUID();
    res.setHeader("x-request-id", requestId);
    res.on("finish", () => {
      log({ requestId, method: req.method, path: req.url?.split("?")[0], status: res.statusCode, ms: now() - started });
    });
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/health") {
        return sendJson(res, 200, { status: "ok", service: "transit-support-agent" });
      }
      if (req.method === "GET" && url.pathname === "/api/lines") {
        const kb = await getKb();
        const disrupted = kb.docs.filter((d) => d.severity < 10).length;
        return sendJson(res, 200, {
          sourceUrl: kb.sourceUrl,
          retrievedAt: kb.retrievedAt,
          summary: { total: kb.docs.length, goodService: kb.docs.length - disrupted, disrupted },
          lines: kb.docs.map(({ id, name, mode, status, severity, reason, validTo }) => ({
            id, name, mode, status, severity, reason, validTo,
          })),
        });
      }
      if (req.method === "POST" && url.pathname === "/api/chat") {
        const retryAfter = rateLimited(req.socket.remoteAddress ?? "unknown");
        if (retryAfter !== null) {
          return sendError(res, 429, "rate_limited", "Too many questions. Please wait and try again.", {
            "retry-after": String(retryAfter),
          });
        }
        const contentType = req.headers["content-type"];
        if (contentType && !contentType.toLowerCase().includes("application/json")) {
          return sendError(res, 415, "unsupported_media_type", "Content-Type must be application/json");
        }
        let body: unknown;
        try {
          body = await readBody(req);
        } catch (error) {
          const tooLarge = error instanceof Error && error.message === "body-too-large";
          return sendError(
            res,
            tooLarge ? 413 : 400,
            tooLarge ? "body_too_large" : "invalid_json",
            tooLarge ? "Request body too large" : "Request body must be valid JSON",
          );
        }
        const question = (body as { question?: unknown })?.question;
        if (typeof question !== "string" || question.trim() === "") {
          return sendError(res, 422, "invalid_question", "Field question must be a non-empty string");
        }
        if (question.trim().length > 500) {
          return sendError(res, 422, "question_too_long", "Field question must be 500 characters or fewer");
        }
        const kb = await getKb();
        return sendJson(res, 200, await answerQuestion(question, kb, llm));
      }
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/app.js")) {
        const file = url.pathname === "/" ? "public/index.html" : "public/app.js";
        try {
          const content = await readFile(join(root, file));
          res.writeHead(200, {
            "content-type": url.pathname === "/" ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
            "cache-control": "no-cache",
            ...SECURITY_HEADERS,
          });
          return res.end(content);
        } catch {
          return sendError(res, 503, "ui_not_built", "UI not built. Run npm run build:ui first.");
        }
      }
      if (["/health", "/api/lines", "/api/chat", "/", "/app.js"].includes(url.pathname)) {
        return sendError(res, 405, "method_not_allowed", "Method not allowed for this route");
      }
      return sendError(res, 404, "not_found", "Not found");
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 300) : "Unexpected error";
      return sendError(res, 502, "upstream_unavailable", message);
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 8000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("PORT must be an integer between 1 and 65535");
    process.exit(2);
  }
  const server = createApp({ log: (entry) => console.info(JSON.stringify(entry)) });
  server.listen(port, () => console.log(`transit-support-agent listening on ${port}`));
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
}
