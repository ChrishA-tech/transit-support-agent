# Transit Support Agent

A customer-facing support agent in TypeScript with a React chat UI. It
answers line status questions from live Transport for London data, cites
its source on every answer, clarifies when a question is ambiguous, and
hands over to a human instead of guessing when a question is outside what
the live data can answer.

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

## Architecture

| File | Responsibility |
| --- | --- |
| `src/tfl.ts` | Live fetch with timeout, retry with backoff, schema validation, worst-status selection |
| `src/retrieval.ts` | Deterministic BM25-style retrieval with exact-name boost and one-typo tolerance |
| `src/agent.ts` | Answer, clarify and handover policy, intent guard, grounded answer composer, optional LLM adapter |
| `src/eval.ts` | Evaluation harness built from the live knowledge base |
| `src/server.ts` | Node HTTP API, input validation, structured errors, serves the UI |
| `src/ui/App.tsx` | React chat UI with live line board, loading, empty and error states |

The optional LLM adapter is off unless the operator sets `LLM_API_KEY` and
`LLM_MODEL` in the environment. When on, it may only rewrite the grounded
answer, and the rewrite is accepted only if the line name and status text
survive verbatim. Otherwise the deterministic answer is used. No paid API
is required to run or evaluate this project.

## Verified results, 17 Dec 2026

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
npm run eval
curl -s -X POST http://127.0.0.1:8000/api/chat -H "Content-Type: application/json" -d '{"question":"Any delays on the Bakerloo line?"}'
```

Node 22 or later.

## Error handling

| Layer | Failure | Behaviour |
| --- | --- | --- |
| Upstream fetch | Timeout, HTTP 429 or 5xx | Retry up to 3 attempts with backoff, then fail loudly |
| Upstream fetch | Other HTTP error | Fail immediately, API returns 502, no fallback data |
| Upstream payload | Schema drift, missing status | Named error identifying the line, run stops |
| Retrieval | No matching line | Handover reply, no citation invented |
| Retrieval | Two lines named | Clarifying question naming both |
| Agent | Out-of-scope intent such as refunds or stations | Handover, even if a word matches a line name |
| Agent | Empty, non-string or over 500 characters | Clarify reply, no retrieval attempted |
| LLM adapter | Error, timeout or ungrounded rewrite | Deterministic grounded answer used instead |
| API | Malformed JSON, empty question, oversized body | 400, 422 and 413 with structured error JSON |
| API | Unknown route, UI not built | 404 and 503 with a plain message |
| React UI | Lines fetch fails | Error banner, chat still usable |
| React UI | Chat request fails | Error bubble with retry guidance, input preserved for resend |
| React UI | Empty input or request in flight | Send disabled, loading bubble shown |

## Error analysis

Findings from live probing on 17 Dec 2026, each fixed and covered by a test:

- Multi-line questions: "Victoria or Northern line?" first answered for
  Victoria only, because the BM25 margin between two named lines exceeded
  the clarify threshold. The policy now clarifies whenever two lines are
  named, regardless of margin.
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

Known limits, stated plainly: retrieval is lexical, so a question that
describes a line without naming it, such as "the yellow line", hands over.
The feed covers line status only, not stations, fares or refunds, and the
agent says so through handover rather than stretching the data. Eval cases
are generated from the same live feed the agent reads, which measures
retrieval and policy behaviour, not open-ended language understanding.

## Licence

MIT. See `LICENSE`.
