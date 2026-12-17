import type { KnowledgeBase, LineDoc } from "./types.ts";

export const TFL_STATUS_URL =
  "https://api.tfl.gov.uk/Line/Mode/tube,dlr,overground,elizabeth-line/Status";

type FetchFn = typeof fetch;

interface RawLine {
  id?: unknown;
  name?: unknown;
  modeName?: unknown;
  lineStatuses?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function parseLines(payload: unknown): LineDoc[] {
  if (!Array.isArray(payload)) {
    throw new Error("TfL payload schema drift: expected an array of lines");
  }
  const docs: LineDoc[] = [];
  for (const raw of payload as RawLine[]) {
    const id = typeof raw.id === "string" ? raw.id : "";
    const name = typeof raw.name === "string" ? raw.name : "";
    const mode = typeof raw.modeName === "string" ? raw.modeName : "";
    if (!id || !name || !Array.isArray(raw.lineStatuses) || raw.lineStatuses.length === 0) {
      throw new Error(`TfL payload schema drift: line ${id || "unknown"} missing id, name or statuses`);
    }
    // Worst current status wins, so a good-service entry never hides a disruption.
    const statuses = raw.lineStatuses.map(asRecord);
    const worst = statuses.reduce((a, b) =>
      Number(a.statusSeverity ?? 99) <= Number(b.statusSeverity ?? 99) ? a : b,
    );
    const status = String(worst.statusSeverityDescription ?? "").trim();
    if (!status) throw new Error(`TfL payload schema drift: line ${id} missing status text`);
    const reason = String(worst.reason ?? "").trim();
    const periods = Array.isArray(worst.validityPeriods) ? worst.validityPeriods.map(asRecord) : [];
    const current = periods.find((p) => p.isNow === true) ?? periods[0] ?? {};
    docs.push({
      id,
      name,
      mode,
      status,
      severity: Number(worst.statusSeverity ?? 99),
      reason,
      validFrom: typeof current.fromDate === "string" ? current.fromDate : null,
      validTo: typeof current.toDate === "string" ? current.toDate : null,
      text: `${name} line ${mode} ${status} ${reason}`.toLowerCase(),
    });
  }
  if (docs.length === 0) throw new Error("TfL payload contained no lines");
  return docs;
}

export async function fetchKnowledgeBase(
  fetchFn: FetchFn = fetch,
  url: string = TFL_STATUS_URL,
  timeoutMs = 10000,
): Promise<KnowledgeBase> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetchFn(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 429 || response.status >= 500) {
        throw new Error(`TfL API HTTP ${response.status} (attempt ${attempt})`);
      }
      if (!response.ok) throw new Error(`TfL API HTTP ${response.status}`);
      return {
        docs: parseLines(await response.json()),
        sourceUrl: url,
        retrievedAt: new Date().toISOString(),
      };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      const retryable = /HTTP (429|5\d\d)|timeout|aborted|fetch failed/i.test(lastError.message);
      if (!retryable || attempt === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
  // No fallback data: a support agent must fail loudly, never invent a status.
  throw new Error(`Live TfL status unavailable: ${lastError?.message ?? "unknown error"}`);
}
