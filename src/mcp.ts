import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { retrieve, tokenise } from "./retrieval.ts";
import { fetchKnowledgeBase } from "./tfl.ts";
import type { KnowledgeBase, LineDoc } from "./types.ts";

// Hand-rolled Model Context Protocol server over stdio, newline-delimited
// JSON-RPC 2.0. This is a protocol-subset implementation, not the official
// MCP SDK, and it adds no dependencies. Supported methods: initialize,
// notifications/initialized, ping, tools/list and tools/call. Everything
// else (resources, prompts, sampling, roots, elicitation, logging,
// completion, progress and cancellation notifications, batch requests and
// the streamable HTTP transport) is unsupported and answered or ignored
// as documented in the README. Stdout carries protocol messages only;
// diagnostics, if any, belong on stderr.

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
export const SERVER_INFO = { name: "transit-support-agent", version: "1.0.0" };
const KNOWN_MODES = ["tube", "dlr", "overground", "elizabeth-line"];
const MAX_LINE_CHARS = 65_536;

// JSON-RPC 2.0 error codes, plus the MCP server-not-initialized code.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const NOT_INITIALIZED = -32002;

type JsonRpcId = string | number | null;

interface JsonRpcErrorBody {
  code: number;
  message: string;
}

class ProtocolError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resultResponse(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(id: JsonRpcId, error: JsonRpcErrorBody): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error };
}

export const TOOLS = [
  {
    name: "get_line_status",
    description:
      "Get the current live status of one TfL line by name or id, for example Bakerloo or elizabeth. " +
      "Returns the worst current status, the disruption reason when present, and the source URL with retrieval time. " +
      "Fails with a tool error when no line matches or the name is ambiguous, rather than guessing.",
    inputSchema: {
      type: "object",
      properties: {
        line: { type: "string", minLength: 1, maxLength: 100, description: "Line name or id, for example Victoria" },
      },
      required: ["line"],
      additionalProperties: false,
    },
  },
  {
    name: "search_lines",
    description:
      "Search live TfL lines by free text and return the best matching lines with their current statuses, " +
      "ranked by the same deterministic retrieval the support agent uses. An empty match list is a valid result.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 200, description: "Free text query, for example severe delays" },
        limit: { type: "integer", minimum: 1, maximum: 19, description: "Maximum lines to return, default 5" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "list_lines",
    description:
      "List live TfL lines with their current statuses, worst severity first so disruptions surface at the top. " +
      "Optionally filter by mode.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: KNOWN_MODES, description: "Optional mode filter" },
      },
      additionalProperties: false,
    },
  },
] as const;

type ToolName = (typeof TOOLS)[number]["name"];

function publicLine(doc: LineDoc): Record<string, unknown> {
  return {
    id: doc.id,
    name: doc.name,
    mode: doc.mode,
    status: doc.status,
    severity: doc.severity,
    reason: doc.reason,
    validFrom: doc.validFrom,
    validTo: doc.validTo,
  };
}

// Tool results follow MCP: text content for every client, plus
// structuredContent for clients that read it. Execution failures such as
// an unknown line or a TfL outage are tool errors (isError true), not
// JSON-RPC errors, so the calling model can see and react to them.
function toolResult(payload: Record<string, unknown>, isError = false): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError,
  };
}

function requireArguments(params: Record<string, unknown>): Record<string, unknown> {
  const args = params.arguments;
  if (args === undefined) return {};
  if (!isRecord(args)) {
    throw new ProtocolError(INVALID_PARAMS, "tools/call params.arguments must be an object");
  }
  return args;
}

function rejectUnknownKeys(args: Record<string, unknown>, allowed: string[], tool: string): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new ProtocolError(
      INVALID_PARAMS,
      `Tool ${tool} does not accept argument(s): ${unknown.join(", ")}. Allowed: ${allowed.join(", ") || "none"}`,
    );
  }
}

function requireString(args: Record<string, unknown>, key: string, maxLength: number): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "" || value.length > maxLength) {
    throw new ProtocolError(
      INVALID_PARAMS,
      `Argument ${key} must be a non-empty string of at most ${maxLength} characters`,
    );
  }
  return value.trim();
}

async function callTool(
  name: ToolName,
  args: Record<string, unknown>,
  getKnowledgeBase: () => Promise<KnowledgeBase>,
): Promise<Record<string, unknown>> {
  // Validate arguments before touching the network, so a malformed call
  // never costs an upstream fetch and never masks a params error.
  let line = "";
  let query = "";
  let limit = 5;
  let mode: string | undefined;
  if (name === "get_line_status") {
    rejectUnknownKeys(args, ["line"], name);
    line = requireString(args, "line", 100);
  } else if (name === "search_lines") {
    rejectUnknownKeys(args, ["query", "limit"], name);
    query = requireString(args, "query", 200);
    if (args.limit !== undefined) {
      if (!Number.isInteger(args.limit) || (args.limit as number) < 1 || (args.limit as number) > 19) {
        throw new ProtocolError(INVALID_PARAMS, "Argument limit must be an integer between 1 and 19");
      }
      limit = args.limit as number;
    }
  } else {
    rejectUnknownKeys(args, ["mode"], name);
    if (args.mode !== undefined) {
      if (typeof args.mode !== "string" || !KNOWN_MODES.includes(args.mode)) {
        throw new ProtocolError(INVALID_PARAMS, `Argument mode must be one of: ${KNOWN_MODES.join(", ")}`);
      }
      mode = args.mode;
    }
  }

  let kb: KnowledgeBase;
  try {
    kb = await getKnowledgeBase();
  } catch (error) {
    // Upstream failure is a tool execution error. No fallback or invented
    // status is ever returned; the message names the failure plainly.
    const message = error instanceof Error ? error.message : "unknown error";
    return toolResult({ error: `Live TfL status unavailable: ${message}` }, true);
  }
  const provenance = { sourceUrl: kb.sourceUrl, retrievedAt: kb.retrievedAt };

  if (name === "list_lines") {
    const lines = kb.docs
      .filter((doc) => mode === undefined || doc.mode === mode)
      .sort((a, b) => a.severity - b.severity || a.name.localeCompare(b.name))
      .map(publicLine);
    return toolResult({ ...provenance, count: lines.length, lines });
  }

  if (name === "search_lines") {
    const matches = retrieve(query, kb.docs, limit).map((entry) => ({
      ...publicLine(entry.doc),
      score: entry.score,
    }));
    return toolResult({ ...provenance, query, count: matches.length, matches });
  }

  // get_line_status: exact id or name first, then retrieval only when a
  // line name actually matched, so a reason-only word match can never be
  // presented as the line the caller asked for.
  const wanted = line.toLowerCase();
  const exact = kb.docs.filter(
    (doc) => doc.id.toLowerCase() === wanted || doc.name.toLowerCase() === wanted,
  );
  if (exact.length === 1) return toolResult({ ...provenance, line: publicLine(exact[0]) });
  // Partial names such as Waterloo for Waterloo and City: every query
  // token must appear in the line name or id, so partial matching stays
  // deterministic and cannot drift onto a line mentioned only in a reason.
  const queryTokens = tokenise(line);
  const partial =
    queryTokens.length === 0
      ? []
      : kb.docs.filter((doc) => {
          const nameTokens = [...tokenise(doc.name), ...doc.id.split("-")];
          return queryTokens.every((token) => nameTokens.includes(token));
        });
  if (partial.length === 1) return toolResult({ ...provenance, line: publicLine(partial[0]) });
  if (partial.length > 1) {
    const candidates = partial.map((doc) => doc.name).join(", ");
    return toolResult(
      { ...provenance, error: `Ambiguous line "${line}". It matches: ${candidates}. Ask for one line by its full name or id.` },
      true,
    );
  }
  const named = retrieve(line, kb.docs, 5).filter((entry) => entry.nameMatch);
  if (named.length === 1) return toolResult({ ...provenance, line: publicLine(named[0].doc) });
  if (named.length > 1) {
    const candidates = named.map((entry) => entry.doc.name).join(", ");
    return toolResult(
      { ...provenance, error: `Ambiguous line "${line}". It matches: ${candidates}. Ask for one line by its full name or id.` },
      true,
    );
  }
  return toolResult(
    { ...provenance, error: `No TfL line matches "${line}". Use list_lines to see the live line names and ids.` },
    true,
  );
}

export interface McpHandler {
  handleMessage: (message: unknown) => Promise<Record<string, unknown> | null>;
  handleLine: (line: string) => Promise<string | null>;
}

export function createMcpHandler(getKnowledgeBase: () => Promise<KnowledgeBase>): McpHandler {
  let initialized = false;

  async function handleMessage(message: unknown): Promise<Record<string, unknown> | null> {
    if (Array.isArray(message)) {
      return errorResponse(null, {
        code: INVALID_REQUEST,
        message: "Batch requests are not supported by this MCP server; send one JSON-RPC message per line",
      });
    }
    if (!isRecord(message)) {
      return errorResponse(null, { code: INVALID_REQUEST, message: "Message must be a JSON-RPC object" });
    }
    const hasId = "id" in message;
    const id: JsonRpcId =
      typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
    if (message.jsonrpc !== "2.0" || typeof message.method !== "string" || message.method === "") {
      // A malformed notification gets no reply, per JSON-RPC; a malformed
      // request gets an invalid-request error so the client can fix it.
      if (!hasId) return null;
      return errorResponse(id, {
        code: INVALID_REQUEST,
        message: 'Message must carry jsonrpc "2.0" and a non-empty string method',
      });
    }
    const method = message.method;
    const params = message.params;

    if (!hasId) {
      // Notifications never receive a response, known or unknown. The
      // initialized notification completes the lifecycle handshake.
      return null;
    }

    try {
      if (method === "ping") return resultResponse(id, {});
      if (method === "initialize") {
        if (initialized) {
          throw new ProtocolError(INVALID_REQUEST, "Server is already initialized; initialize may be sent once");
        }
        if (!isRecord(params) || typeof params.protocolVersion !== "string" || params.protocolVersion === "") {
          throw new ProtocolError(INVALID_PARAMS, "initialize params.protocolVersion must be a non-empty string");
        }
        if (params.capabilities !== undefined && !isRecord(params.capabilities)) {
          throw new ProtocolError(INVALID_PARAMS, "initialize params.capabilities must be an object when present");
        }
        if (params.clientInfo !== undefined && !isRecord(params.clientInfo)) {
          throw new ProtocolError(INVALID_PARAMS, "initialize params.clientInfo must be an object when present");
        }
        // Version negotiation: echo a supported requested version, else
        // answer with the newest version this server supports and let the
        // client decide whether to continue or disconnect.
        const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(params.protocolVersion)
          ? params.protocolVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        initialized = true;
        return resultResponse(id, {
          protocolVersion: negotiated,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            "Live Transport for London line status tools. Every result carries its source URL and retrieval time. " +
            "Line status only: stations, fares and refunds are not covered by the feed.",
        });
      }
      if (!initialized) {
        throw new ProtocolError(NOT_INITIALIZED, "Server not initialized; send initialize first");
      }
      if (method === "tools/list") {
        if (params !== undefined && !isRecord(params)) {
          throw new ProtocolError(INVALID_PARAMS, "tools/list params must be an object when present");
        }
        // No pagination: the full tool list is always returned and no
        // nextCursor is issued, so a cursor parameter is ignored safely.
        return resultResponse(id, { tools: TOOLS });
      }
      if (method === "tools/call") {
        if (!isRecord(params) || typeof params.name !== "string" || params.name === "") {
          throw new ProtocolError(INVALID_PARAMS, "tools/call params.name must be a non-empty string");
        }
        const tool = TOOLS.find((entry) => entry.name === params.name);
        if (!tool) {
          throw new ProtocolError(
            INVALID_PARAMS,
            `Unknown tool "${params.name}". Available tools: ${TOOLS.map((entry) => entry.name).join(", ")}`,
          );
        }
        return resultResponse(id, await callTool(tool.name, requireArguments(params), getKnowledgeBase));
      }
      throw new ProtocolError(METHOD_NOT_FOUND, `Method not found: ${method}`);
    } catch (error) {
      if (error instanceof ProtocolError) {
        return errorResponse(id, { code: error.code, message: error.message });
      }
      const messageText = error instanceof Error ? error.message : "unknown error";
      return errorResponse(id, { code: -32603, message: `Internal error: ${messageText}` });
    }
  }

  async function handleLine(line: string): Promise<string | null> {
    const trimmed = line.trim();
    if (trimmed === "") return null;
    if (trimmed.length > MAX_LINE_CHARS) {
      return JSON.stringify(
        errorResponse(null, { code: INVALID_REQUEST, message: `Message exceeds ${MAX_LINE_CHARS} characters` }),
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return JSON.stringify(errorResponse(null, { code: PARSE_ERROR, message: "Parse error: line is not valid JSON" }));
    }
    const response = await handleMessage(parsed);
    return response === null ? null : JSON.stringify(response);
  }

  return { handleMessage, handleLine };
}

// Live knowledge base with the same 60 second in-memory cache the HTTP
// server uses, so a burst of tool calls costs one upstream fetch. The
// retrieval timestamp in every result is the fetch time of the cached
// copy, stated plainly rather than refreshed to look newer than it is.
export function liveKnowledgeBaseProvider(cacheMs = 60_000): () => Promise<KnowledgeBase> {
  let cache: { kb: KnowledgeBase; at: number } | null = null;
  return async () => {
    const now = Date.now();
    if (cache && now - cache.at < cacheMs) return cache.kb;
    const kb = await fetchKnowledgeBase();
    cache = { kb, at: now };
    return kb;
  };
}

export async function runStdio(
  input: Readable,
  output: Writable,
  handler: McpHandler,
): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  // Messages are handled in arrival order, one response line each, so a
  // slow upstream fetch can never reorder replies on the wire.
  for await (const line of lines) {
    const response = await handler.handleLine(line);
    if (response !== null) output.write(`${response}\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const handler = createMcpHandler(liveKnowledgeBaseProvider());
  runStdio(process.stdin, process.stdout, handler).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`transit-support-agent MCP server failed: ${message}`);
    process.exitCode = 1;
  });
}
