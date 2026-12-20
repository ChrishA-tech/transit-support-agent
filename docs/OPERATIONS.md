# Operations runbook

## Service shape
- One Node 22 process serves the React UI, the HTTP API and, separately,
  the MCP stdio server. No database and no paid API are required.
- Live TfL line status is fetched at run time and cached in memory for
  60 seconds with singleflight sharing, so concurrent callers share one
  upstream fetch. A failed fetch is never cached and never replaced with
  fallback data.

## Health and signals
- `GET /health` returns service liveness only. It does not prove TfL is
  reachable; check `GET /api/lines` for upstream health and retrieval time.
- Every response carries `x-request-id`. The server logs one JSON line per
  request with request id, method, path, status and milliseconds. Question
  text and personal data are not logged.
- Watch for rising 502 `upstream_unavailable`, 429 `rate_limited` and
  latency on `/api/chat`. A 502 means the agent refused to guess.

## Limits and safety
- Chat is rate limited per client address, 60 questions per minute by
  default, with `Retry-After` on 429.
- Bodies are capped at 16 KB, questions at 500 characters, and non-JSON
  content types are rejected with 415.
- Security headers include a restrictive content security policy,
  `nosniff`, no-referrer and frame denial.
- The optional LLM adapter stays off unless `LLM_API_KEY` and `LLM_MODEL`
  are set by the operator. A rewrite is accepted only when the grounded
  line name and status survive verbatim.

## Failure playbook
1. TfL outage or schema drift: API returns 502, UI shows an error state,
   chat hands over rather than inventing a status. Wait for upstream
   recovery; do not add fallback data.
2. UI not built: API returns 503 `ui_not_built`. Run `npm run build:ui`.
3. Bad port configuration: the process exits with code 2 and a plain
   message. Set `PORT` to an integer between 1 and 65535.
4. Shutdown: SIGTERM and SIGINT close the HTTP server gracefully.

## Release checklist
- `npm run check` passes: typecheck, tests and UI build.
- `npm run eval` against the live feed, with source and retrieval time
  recorded beside any quoted metric.
- README metrics updated only from that fresh run, with honest limits.
- No deployment, spend or public push without explicit approval.
