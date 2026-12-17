import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { answerQuestion, llmAdapterFromEnv } from "./agent.ts";
import { fetchKnowledgeBase } from "./tfl.ts";
import type { KnowledgeBase } from "./types.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_MS = 60_000;
let cache: { kb: KnowledgeBase; at: number } | null = null;

export async function getKnowledgeBase(now = Date.now()): Promise<KnowledgeBase> {
  if (cache && now - cache.at < CACHE_MS) return cache.kb;
  const kb = await fetchKnowledgeBase();
  cache = { kb, at: now };
  return kb;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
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

export function createApp() {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/health") {
        return sendJson(res, 200, { status: "ok" });
      }
      if (req.method === "GET" && url.pathname === "/api/lines") {
        const kb = await getKnowledgeBase();
        return sendJson(res, 200, {
          sourceUrl: kb.sourceUrl,
          retrievedAt: kb.retrievedAt,
          lines: kb.docs.map(({ id, name, mode, status, severity }) => ({ id, name, mode, status, severity })),
        });
      }
      if (req.method === "POST" && url.pathname === "/api/chat") {
        let body: unknown;
        try {
          body = await readBody(req);
        } catch (error) {
          const tooLarge = error instanceof Error && error.message === "body-too-large";
          return sendJson(res, tooLarge ? 413 : 400, {
            error: tooLarge ? "Request body too large" : "Request body must be valid JSON",
          });
        }
        const question = (body as { question?: unknown })?.question;
        if (typeof question !== "string" || question.trim() === "") {
          return sendJson(res, 422, { error: "Field question must be a non-empty string" });
        }
        const kb = await getKnowledgeBase();
        return sendJson(res, 200, await answerQuestion(question, kb, llmAdapterFromEnv()));
      }
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/app.js")) {
        const file = url.pathname === "/" ? "public/index.html" : "public/app.js";
        try {
          const content = await readFile(join(root, file));
          res.writeHead(200, { "content-type": url.pathname === "/" ? "text/html" : "text/javascript" });
          return res.end(content);
        } catch {
          return sendJson(res, 503, { error: "UI not built. Run npm run build:ui first." });
        }
      }
      return sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      // Upstream failure is a 502 with a plain message, never a guessed status.
      const message = error instanceof Error ? error.message : "Unexpected error";
      return sendJson(res, 502, { error: message });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 8000);
  createApp().listen(port, () => console.log(`transit-support-agent listening on ${port}`));
}
