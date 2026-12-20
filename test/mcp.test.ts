import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createMcpHandler, liveKnowledgeBaseProvider, runStdio } from "../src/mcp.ts";
import { parseLines } from "../src/tfl.ts";
import type { KnowledgeBase } from "../src/types.ts";

// Tiny test-only fixture, labelled as such. No status below is presented
// as live data; the live smoke test at the end is the only live check and
// it is opt-in so the default suite stays offline and deterministic.
const fixturePayload = [
  {
    id: "victoria", name: "Victoria", modeName: "tube",
    lineStatuses: [{ statusSeverity: 10, statusSeverityDescription: "Good Service", reason: "", validityPeriods: [] }],
  },
  {
    id: "bakerloo", name: "Bakerloo", modeName: "tube",
    lineStatuses: [
      { statusSeverity: 10, statusSeverityDescription: "Good Service", reason: "", validityPeriods: [] },
      { statusSeverity: 6, statusSeverityDescription: "Severe Delays", reason: "Bakerloo Line: Severe delays due to train cancellations.", validityPeriods: [] },
    ],
  },
  {
    id: "waterloo-city", name: "Waterloo & City", modeName: "tube",
    lineStatuses: [{ statusSeverity: 10, statusSeverityDescription: "Good Service", reason: "", validityPeriods: [] }],
  },
  {
    id: "dlr", name: "DLR", modeName: "dlr",
    lineStatuses: [{ statusSeverity: 9, statusSeverityDescription: "Minor Delays", reason: "DLR: Minor delays.", validityPeriods: [] }],
  },
];

const fixtureKb: KnowledgeBase = {
  docs: parseLines(fixturePayload),
  sourceUrl: "test://fixture",
  retrievedAt: "2026-01-01T00:00:00.000Z",
};

type Message = Record<string, any>;

async function initializedHandler(getKb: () => Promise<KnowledgeBase> = async () => fixtureKb) {
  const handler = createMcpHandler(getKb);
  const init = (await handler.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.0.0" },
    },
  })) as Message;
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(await handler.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  return handler;
}

async function callTool(handler: Awaited<ReturnType<typeof initializedHandler>>, name: string, args?: unknown) {
  return (await handler.handleMessage({
    jsonrpc: "2.0",
    id: 99,
    method: "tools/call",
    params: args === undefined ? { name } : { name, arguments: args },
  })) as Message;
}

test("initialize handshake negotiates version and declares tools capability", async () => {
  const handler = createMcpHandler(async () => fixtureKb);
  const init = (await handler.handleMessage({
    jsonrpc: "2.0",
    id: "init-1",
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "c", version: "1" } },
  })) as Message;
  assert.equal(init.id, "init-1");
  assert.equal(init.result.protocolVersion, "2024-11-05");
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  assert.equal(init.result.serverInfo.name, "transit-support-agent");

  const again = (await handler.handleMessage({
    jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-03-26" },
  })) as Message;
  assert.equal(again.error.code, -32600);

  const future = createMcpHandler(async () => fixtureKb);
  const negotiated = (await future.handleMessage({
    jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2999-01-01" },
  })) as Message;
  assert.equal(negotiated.result.protocolVersion, "2025-06-18");

  const badParams = createMcpHandler(async () => fixtureKb);
  const rejected = (await badParams.handleMessage({
    jsonrpc: "2.0", id: 1, method: "initialize", params: {},
  })) as Message;
  assert.equal(rejected.error.code, -32602);
});

test("requests before initialize fail with not-initialized, ping still answers", async () => {
  const handler = createMcpHandler(async () => fixtureKb);
  const early = (await handler.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as Message;
  assert.equal(early.error.code, -32002);
  const ping = (await handler.handleMessage({ jsonrpc: "2.0", id: 2, method: "ping" })) as Message;
  assert.deepEqual(ping.result, {});
});

test("tools/list exposes the three transit tools with input schemas", async () => {
  const handler = await initializedHandler();
  const listed = (await handler.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as Message;
  assert.deepEqual(
    listed.result.tools.map((tool: Message) => tool.name),
    ["get_line_status", "search_lines", "list_lines"],
  );
  for (const tool of listed.result.tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.description.length > 20);
  }
});

test("get_line_status returns fixture status with source and retrieval time", async () => {
  const handler = await initializedHandler();
  const reply = await callTool(handler, "get_line_status", { line: "Bakerloo" });
  assert.equal(reply.result.isError, false);
  assert.equal(reply.result.structuredContent.line.status, "Severe Delays");
  assert.equal(reply.result.structuredContent.sourceUrl, "test://fixture");
  assert.equal(reply.result.structuredContent.retrievedAt, "2026-01-01T00:00:00.000Z");
  assert.match(reply.result.content[0].text, /Severe Delays/);

  const partial = await callTool(handler, "get_line_status", { line: "Waterloo" });
  assert.equal(partial.result.structuredContent.line.id, "waterloo-city");

  const typo = await callTool(handler, "get_line_status", { line: "Victorua" });
  assert.equal(typo.result.structuredContent.line.id, "victoria");
});

test("get_line_status tool errors on unknown and ambiguous lines instead of guessing", async () => {
  const handler = await initializedHandler();
  const unknown = await callTool(handler, "get_line_status", { line: "Hogwarts Express" });
  assert.equal(unknown.result.isError, true);
  assert.match(unknown.result.structuredContent.error, /No TfL line matches/);

  const ambiguous = await callTool(handler, "get_line_status", { line: "Victoria Bakerloo" });
  assert.equal(ambiguous.result.isError, true);
  assert.match(ambiguous.result.structuredContent.error, /Ambiguous line/);
});

test("search_lines ranks matches and list_lines filters by mode, worst first", async () => {
  const handler = await initializedHandler();
  const search = await callTool(handler, "search_lines", { query: "severe delays", limit: 2 });
  assert.equal(search.result.isError, false);
  assert.equal(search.result.structuredContent.matches[0].id, "bakerloo");
  assert.equal(search.result.structuredContent.sourceUrl, "test://fixture");

  const empty = await callTool(handler, "search_lines", { query: "zzzzqqqq" });
  assert.equal(empty.result.isError, false);
  assert.equal(empty.result.structuredContent.count, 0);

  const all = await callTool(handler, "list_lines");
  assert.equal(all.result.structuredContent.count, 4);
  assert.equal(all.result.structuredContent.lines[0].id, "bakerloo");

  const dlrOnly = await callTool(handler, "list_lines", { mode: "dlr" });
  assert.deepEqual(
    dlrOnly.result.structuredContent.lines.map((line: Message) => line.id),
    ["dlr"],
  );
});

test("invalid method, unknown tool and invalid params return JSON-RPC errors", async () => {
  const handler = await initializedHandler();
  const unknownMethod = (await handler.handleMessage({
    jsonrpc: "2.0", id: 3, method: "resources/list",
  })) as Message;
  assert.equal(unknownMethod.error.code, -32601);

  const unknownTool = await callTool(handler, "get_station_status", {});
  assert.equal(unknownTool.error.code, -32602);
  assert.match(unknownTool.error.message, /Unknown tool/);

  for (const [name, args] of [
    ["get_line_status", {}],
    ["get_line_status", { line: 42 }],
    ["get_line_status", { line: "   " }],
    ["get_line_status", { line: "Victoria", extra: true }],
    ["search_lines", { query: "delays", limit: 0 }],
    ["search_lines", { query: "delays", limit: 2.5 }],
    ["list_lines", { mode: "bus" }],
  ] as const) {
    const reply = await callTool(handler, name, args);
    assert.equal(reply.error.code, -32602, `${name} ${JSON.stringify(args)}`);
  }

  const badArguments = (await handler.handleMessage({
    jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_lines", arguments: "dlr" },
  })) as Message;
  assert.equal(badArguments.error.code, -32602);
});

test("upstream failure is a tool error with no invented status", async () => {
  const handler = await initializedHandler(async () => {
    throw new Error("Live TfL status unavailable: TfL API HTTP 503");
  });
  const reply = await callTool(handler, "get_line_status", { line: "Victoria" });
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.structuredContent.error, /Live TfL status unavailable/);
  assert.equal(reply.result.structuredContent.line, undefined);
});

test("framing: parse errors, invalid requests, batches and notifications", async () => {
  const handler = await initializedHandler();
  const parse = JSON.parse((await handler.handleLine("{not json")) as string) as Message;
  assert.equal(parse.error.code, -32700);
  assert.equal(parse.id, null);

  const batch = JSON.parse(
    (await handler.handleLine(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]))) as string,
  ) as Message;
  assert.equal(batch.error.code, -32600);

  const wrongVersion = (await handler.handleMessage({ jsonrpc: "1.0", id: 5, method: "ping" })) as Message;
  assert.equal(wrongVersion.error.code, -32600);

  assert.equal(await handler.handleLine(""), null);
  assert.equal(await handler.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled" })), null);
  const oversized = JSON.parse((await handler.handleLine("x".repeat(70_000))) as string) as Message;
  assert.equal(oversized.error.code, -32600);
});

test("stdio transport answers newline-delimited messages in order", async () => {
  const handler = createMcpHandler(async () => fixtureKb);
  const input = new PassThrough();
  const output = new PassThrough();
  let received = "";
  output.on("data", (chunk: Buffer) => {
    received += chunk.toString("utf8");
  });
  const done = runStdio(input, output, handler);
  const init = JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} },
  });
  // Split one message across chunks and batch the rest in a single write,
  // which is how real stdio clients deliver bytes.
  input.write(init.slice(0, 20));
  input.write(`${init.slice(20)}\n${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  await done;
  const replies = received.trim().split("\n").map((line) => JSON.parse(line) as Message);
  assert.equal(replies.length, 2);
  assert.equal(replies[0].result.serverInfo.name, "transit-support-agent");
  assert.equal(replies[1].result.tools.length, 3);
});

test("entrypoint process speaks MCP over real stdio without network for tools/list", async () => {
  const child = spawn(process.execPath, ["src/mcp.ts"], { cwd: new URL("..", import.meta.url).pathname });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.stdin.end(
    [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "spawn-test", version: "0" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      "",
    ].join("\n"),
  );
  const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
  assert.equal(exitCode, 0, stderr);
  const replies = stdout.trim().split("\n").map((line) => JSON.parse(line) as Message);
  assert.equal(replies.length, 2);
  assert.equal(replies[1].result.tools.length, 3);
});

// Opt-in live smoke: run with MCP_LIVE_SMOKE=1 npm test. It fetches the
// real TfL feed at run time and checks provenance fields, never a fixed
// status, because live statuses change.
test(
  "live smoke: list_lines returns live TfL lines with provenance",
  { skip: process.env.MCP_LIVE_SMOKE === "1" ? false : "set MCP_LIVE_SMOKE=1 to run against live TfL" },
  async () => {
    const handler = await initializedHandler(liveKnowledgeBaseProvider());
    const reply = await callTool(handler, "list_lines");
    assert.equal(reply.result.isError, false);
    assert.match(reply.result.structuredContent.sourceUrl, /^https:\/\/api\.tfl\.gov\.uk\//);
    assert.ok(reply.result.structuredContent.count >= 10);
    const retrievedAt = Date.parse(reply.result.structuredContent.retrievedAt);
    assert.ok(Math.abs(Date.now() - retrievedAt) < 120_000);
    console.log(
      `live smoke retrievedAt=${reply.result.structuredContent.retrievedAt} lines=${reply.result.structuredContent.count}`,
    );
  },
);
