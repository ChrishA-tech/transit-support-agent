# Transit Support Agent

A customer-facing support agent in TypeScript with a React chat UI. It
answers line status questions from live Transport for London data, cites
its source on every answer, answers network overview and multi-line questions, clarifies when a question is ambiguous, and
hands over to a human instead of guessing when a question is outside what
the live data can answer. The same live data is also exposed to MCP
(Model Context Protocol) clients through a stdio server, described below.

## Live data only

- Source: `https://api.tfl.gov.uk/Line/Mode/tube,dlr,overground,elizabeth-line/Status`
  fetched live at run time, no API key, cached in memory for 60 seconds.
- Every answer carries the source URL and retrieval timestamp.
- There is no bundled or fallback dataset. Upstream timeouts, HTTP errors
  and schema drift fail loudly: the API returns 502 and the UI shows an
  error state. A support agent must never invent a status.
- Unit test fixtures are tiny and test-only. No number below comes from them.
- Evaluation cases are generated from the live knowledge base at run time,
  so the expected line always exists in the data retrieved for that run.
- Attribution: Powered by TfL Open Data. Contains OS data © Crown
  copyright and database rights 2016 and Geomni UK Map data © and
  database rights [2019]. Not affiliated with or endorsed by Transport
  for London. No TfL roundel or branding is used.

## Business value

For a transport operator or support team, the value is deflection with
trust: routine line status questions are answered instantly from the live
feed with a citation, ambiguous questions clarify with tappable options,
and anything the feed cannot answer hands over to a human instead of
guessing. The network board shows good service and disruption counts,
worst lines first, so staff and customers see the same truth. Every
answer, error and handover is measurable through the evaluation harness
and structured request logs that never store question text.

## The interface

- **Evidence on every answer.** "How this was checked" shows why the agent answered, asked or handed over, the exact status it quoted with a link and time, the lines it considered with their scores, and whether a language model reworded it.
- **Handover summary.** When a question goes to a person, the page writes up the conversation so the customer does not have to repeat it.
- **Checked data only.** The page rejects any reply about named lines that arrives without a citation or with a source that is not https.

Six browser tests run in Chromium against the live TfL feed on every push: the quoted status matches the board, out-of-scope questions are handed over, a failed load can be retried, light and dark mode have no accessibility violations that axe-core can detect (WCAG 2.2 AA rules), and the page works on a 360 px phone from the keyboard. The first run found a status colour with too little contrast in dark mode, now fixed. Automated tools find only part of accessibility problems.

```bash
npm run e2e                # small test-only feed
E2E_LIVE=1 npm run e2e     # the real TfL feed
```

## Architecture

| File | Responsibility |
| --- | --- |
| `src/tfl.ts` | Live fetch with timeout, retry with backoff, schema validation, worst-status selection |
| `src/retrieval.ts` | Deterministic BM25-style retrieval with exact-name boost and one-typo tolerance |
| `src/agent.ts` | Answer, clarify and handover policy, intent guard, grounded answer composer, optional LLM adapter |
| `src/eval.ts` | Evaluation harness built from the live knowledge base, per-kind breakdown |
| `src/server.ts` | Node HTTP API, rate limiting, security headers, request ids, singleflight cache, serves the UI |
| `src/mcp.ts` | MCP server over stdio, hand-rolled JSON-RPC, transit tools over the same live feed |
| `src/ui/App.tsx` | React composition root wiring state, API client and components |
| `src/ui/api.ts` | Typed API client with runtime response validation and named errors |
| `src/ui/components.tsx` | Typed presentational components: line board, chat thread, form |
| `src/ui/state.ts` | Pure chat state reducer, unit tested without a DOM |

The optional LLM adapter is off unless the operator sets `LLM_API_KEY` and
`LLM_MODEL` in the environment. When on, it may only rewrite the grounded
answer, and the rewrite is accepted only if the line name and status text
survive verbatim. Otherwise the deterministic answer is used. No paid API
is required to run or evaluate this project.

## MCP server

`npm run mcp` starts a Model Context Protocol server on stdio, speaking
newline-delimited JSON-RPC 2.0, so an MCP client can call the transit
tools directly. It is a hand-rolled protocol-subset implementation in
TypeScript with no new dependencies. It is not built on the official MCP
SDK, and it does not claim full protocol compliance. Stdout carries
protocol messages only.

Supported methods:

| Method | Behaviour |
| --- | --- |
| `initialize` | Version negotiation across 2025-06-18, 2025-03-26 and 2024-11-05, declares the tools capability |
| `notifications/initialized` | Accepted, no reply, completes the handshake |
| `ping` | Empty result, answered even before initialize |
| `tools/list` | The three tools below with JSON input schemas, no pagination |
| `tools/call` | Runs one tool, returns text content plus structured content |

Unsupported, stated plainly: resources, prompts, sampling, roots,
elicitation, logging, completion, progress and cancellation handling,
tool list change notifications, batch requests and the streamable HTTP
transport. An unsupported request method returns JSON-RPC error -32601,
an unsupported notification is ignored, and a batch request returns
-32600. Requests other than ping and initialize before the handshake
return -32002.

Tools, all reading the same live TfL feed with source URL and retrieval
time in every result, cached in memory for 60 seconds:

| Tool | Arguments | Result |
| --- | --- | --- |
| `get_line_status` | `line` name or id | Worst current status, reason and validity window for one line |
| `search_lines` | `query`, optional `limit` 1 to 19 | Best matching lines with statuses and retrieval scores |
| `list_lines` | optional `mode` filter | All live lines, worst severity first |

Protocol errors and tool errors are kept separate, as MCP intends. A
malformed message, unknown method, unknown tool or invalid argument is
a JSON-RPC error (-32700, -32600, -32601 or -32602). A well-formed call
that cannot be answered from live data, such as an unknown or ambiguous
line or a TfL outage, is a tool result with `isError` true and a plain
message. No fallback or invented status is ever returned. Arguments are
validated before any upstream fetch, unknown argument keys are rejected,
and a single input line is capped at 65536 characters.

Example session, one JSON-RPC message per line:

```bash
printf '%s\n%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"example","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_line_status","arguments":{"line":"Bakerloo"}}}' \
  | node src/mcp.ts
```

Verified 20 Dec 2026: the default suite passes 26 tests with 1 skipped
(the opt-in live smoke). Run with `MCP_LIVE_SMOKE=1 npm test`, the live
smoke fetched 19 live lines at 2026-12-20T02:57:54Z and a manual stdio
`get_line_status` call for Bakerloo at 2026-12-20T02:57:56Z returned the
truthful overnight status "Service Closed" with reason and validity
window from the feed. Fixture statuses in the unit tests are labelled
test-only and no metric comes from them.

## Safety fix, 28 Dec 2026

Until this date the agent checked for a few blocked words and answered everything else. Any question that named a line got that line's status, so "Someone has collapsed on the Victoria line" was answered with "Good Service". The 65 generated cases missed it because they are all built from templates.

- **Emergencies come first.** Words about injury, violence, fire or people on the track get a message to call 999, with no line status, and go to a person.
- **Only known questions are answered.** Every word must be a line name or part of asking how a line is running now. Anything else goes to a person.

| Hand-written questions | For a person | Emergency | Answerable |
| --- | --- | --- | --- |
| Used while writing the rules | 12 of 12 | 3 of 3 | 3 of 3 |
| Held out, scored once | 20 of 20 | 8 of 8 | 15 of 15 |

CI fails if any question meant for a person is given a line status (`npm run eval:real`). **Limits:** one person wrote both the rules and [the questions](eval/real-questions.json), so real customers will find gaps. The emergency list is keywords, not understanding. The cost of this design is that unusual wording is sometimes handed over when it could have been answered.

## Which numbers are current

The current evaluation has **65 cases** (59 answerable, 5 out of scope, 1 too short), from the evening run on 20 Dec 2026. The runs on 17 Dec and earlier on 20 Dec had 62 cases (56 answerable); the later upgrade added three answerable ones. Older results are kept below as history.

## Earlier results, 17 Dec 2026 (62 cases)

Live evaluation run at 2026-12-17T18:54:30Z against 19 live lines:

| Check | Result |
| --- | --- |
| Eval cases | 62 total, 56 answerable, 6 handover or clarify |
| Retrieval top-1 accuracy | 100% |
| Grounded answers with citation | 100% |
| Handover accuracy on out-of-scope | 100% |
| Answer latency | p50 under 1 ms, max 2 ms, excluding the live fetch |
| Tests | 10 passed |
| Line coverage | 84.38% all files, retrieval and TfL client 100% |
| Typecheck and UI build | Pass |

Live statuses at that moment included Bakerloo Severe Delays and Elizabeth
line Severe Delays, and the agent quoted both with reasons and validity
times from the feed.

## Run

```bash
npm install
npm run build:ui
npm start
# open http://127.0.0.1:8000
npm test
npm run check
MCP_LIVE_SMOKE=1 npm test
npm run mcp
npm run eval
curl -s -X POST http://127.0.0.1:8000/api/chat -H "Content-Type: application/json" -d '{"question":"Any delays on the Bakerloo line?"}'
```

Node 22 or later.

## Earlier results, 20 Dec 2026 (62 cases)

Live evaluation run at 2026-12-20T13:02:31Z against 19 live lines:
62 cases, 56 answerable, retrieval top-1 100%, grounded answers with
citation 100%, handover accuracy 100%, answer latency p50 0 ms and
max 4 ms excluding the live fetch, zero failures. The typed UI upgrade
split the React app into a validated API client, typed components and a
pure state reducer; the suite passes 26 tests with 1 skipped opt-in live
smoke, typecheck and UI build pass, line coverage 91.58% across the
files the test runner instruments, and a live server smoke returned
health, 19 lines and a cited Victoria line answer, all retrieved
2026-12-20T13:02:34Z. Server errors now carry stable codes alongside
the plain message, wrong methods return 405, and over-long questions
return 422 before any upstream fetch.

## Current results, 20 Dec 2026 evening (65 cases)

Live evaluation run at 2026-12-20T22:26:01Z against 19 live lines:
65 cases, 59 answerable, retrieval top-1 100%, grounded answers with
citation 100%, and every per-kind bucket at 100% (direct 19, delay
wording 19, typo 18, overview 2, multi-line 1, out-of-scope 5,
too-short 1), zero failures, answer latency p50 0 ms and max 20 ms
excluding the live fetch. Handover is reported split, not as one
blended number: correct handover 5 of 5 out-of-scope cases (100%),
missed handover 0 of 5, and unnecessary handover 0 of 59 answerable
cases (0%). Clarify cases are excluded from both handover rates.
Cases are generated from the live feed, so this is not a
human-labelled held-out set and the split must be read with that
limit. The suite passed 35 unit tests that evening, and 38 now; 6 browser tests run on the live feed.
Typecheck and UI build pass. Operations guidance lives in
`docs/OPERATIONS.md`.

## Error handling

| Layer | Failure | Behaviour |
| --- | --- | --- |
| Upstream fetch | Timeout, HTTP 429 or 5xx | Retry up to 3 attempts with backoff, then fail loudly |
| Upstream fetch | Other HTTP error | Fail immediately, API returns 502, no fallback data |
| Upstream payload | Schema drift, missing status | Named error identifying the line, run stops |
| Retrieval | No matching line | Handover reply, no citation invented |
| Retrieval | Two or three lines named | Each line answered grounded, in question order, one citation per line |
| Agent | Network overview, no line named | Disrupted count and worst-first list from the live feed, cited |
| Agent | Someone may be in danger | Told to call 999 and handed over, no line status shown |
| Agent | Any word outside line-status questions | Handover, even if a line is named |
| Agent | Empty, non-string or over 500 characters | Clarify reply, no retrieval attempted |
| LLM adapter | Error, timeout or ungrounded rewrite | Deterministic grounded answer used instead |
| API | Malformed JSON, empty question, oversized body | 400, 422 and 413 with structured error JSON |
| API | Wrong content type, chat rate limit exceeded | 415 and 429 with stable codes and Retry-After |
| API | Concurrent callers during a cache refresh | Singleflight: one upstream fetch shared, failure never cached |
| API | Unknown route, UI not built | 404 and 503 with a plain message |
| React UI | Lines fetch fails | Error banner, chat still usable |
| React UI | Chat request fails | Error bubble with retry guidance, input preserved for resend |
| React UI | Empty input or request in flight | Send disabled, loading bubble shown |
| MCP framing | Line is not valid JSON, batch request, oversized line | JSON-RPC -32700 or -32600, server keeps running |
| MCP lifecycle | Tool request before initialize, initialize sent twice | JSON-RPC -32002 or -32600, ping still answered |
| MCP dispatch | Unknown method or unknown tool | JSON-RPC -32601 or -32602 naming what is available |
| MCP arguments | Missing, wrong type, out of range or unknown argument key | JSON-RPC -32602 before any upstream fetch |
| MCP tool call | Unknown line, ambiguous line or TfL outage | Tool result with `isError` true, no invented status |

## Error analysis

Findings from live probing on 17 Dec 2026, each fixed and covered by a test:

- Multi-line questions: "Victoria or Northern line?" first answered for
  Victoria only, because the BM25 margin between two named lines exceeded
  the clarify threshold. The policy first clarified, and now answers each
  named line grounded in question order with one citation per line.
- Network overview: "Any delays today?" named no line, so retrieval found
  nothing and the agent handed over on the most common support question.
  An overview intent now answers from the whole live feed, disrupted
  lines worst first, and partial names such as Hammersmith or Waterloo
  and the Lizzy alias resolve to their line.
- Station-name false match: "Is Waterloo station open?" retrieved the
  Waterloo and City line at low confidence and answered about the line,
  not the station. An intent guard now hands over station, ticket, fare,
  refund, bicycle, weather and lost property questions, because the live
  status feed cannot answer them.
- Name grammar: the feed names one line "Elizabeth line", which produced
  "the Elizabeth line line". The composer now strips a trailing "line"
  from the display name.
- Worst-status selection: lines can carry several statuses at once. Taking
  the first entry could show Good Service beside a disruption, so parsing
  keeps the lowest severity number and a test pins that behaviour.
- Reason text cross-talk: disruption reasons mention other lines, for
  example Bakerloo tickets accepted on the Lioness line. The exact-name
  boost keeps the named line first; reason-only matches stay below the
  answer threshold and hand over.

MCP design findings, each pinned by a test:

- Protocol errors versus tool errors: returning a TfL outage as a
  JSON-RPC error would hide it from the calling model, which only sees
  tool results. Outages, unknown lines and ambiguous lines are therefore
  `isError` tool results, while malformed messages and invalid arguments
  stay JSON-RPC errors for the client to fix.
- Reason text cross-talk applies to tools too: a disruption reason can
  name another line, so `get_line_status` accepts exact, partial-name or
  name-matched retrieval results only. A reason-only word match returns
  a no-match tool error instead of the wrong line.
- Partial names: "Waterloo" alone retrieves weakly because the feed name
  is "Waterloo & City" and retrieval boosts full-name matches. A
  deterministic partial-name step, where every query token must appear
  in the line name or id, resolves it without loosening matching.
- Cache honesty: tool results carry the retrieval time of the cached
  fetch, up to 60 seconds old, rather than the call time. The timestamp
  never looks fresher than the data behind it.
- Stdio ordering: messages are handled one at a time in arrival order,
  so a slow upstream fetch cannot reorder replies, and stdout carries
  protocol messages only.

Known limits, stated plainly: retrieval is lexical, so a question that
describes a line without naming it, such as "the yellow line", hands over.
The feed covers line status only, not stations, fares or refunds, and the
agent says so through handover rather than stretching the data. Eval cases
are generated from the same live feed the agent reads, which measures
retrieval and policy behaviour, not open-ended language understanding.
The MCP server is a protocol subset without the official SDK, as listed
in its section, so clients that require resources, prompts or the HTTP
transport will not work against it.

## Licence

MIT. See `LICENSE`.
