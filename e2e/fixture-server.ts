// Test-only server with invented statuses, for running the browser tests without the live feed.
import { createApp } from "../src/server.ts";
import type { LineDoc } from "../src/types.ts";

const line = (id: string, name: string, status: string, severity: number, reason = ""): LineDoc => ({
  id, name, mode: "tube", status, severity, reason, validFrom: null, validTo: null,
  text: `${name} line ${status} ${reason}`,
});
const kb = {
  docs: [
    line("victoria", "Victoria", "Good Service", 10),
    line("bakerloo", "Bakerloo", "Severe Delays", 6, "Test-only reason."),
    line("central", "Central", "Minor Delays", 9),
  ],
  sourceUrl: "https://example.invalid/test-only",
  retrievedAt: new Date().toISOString(),
};
createApp({ getKb: async () => kb, llm: null }).listen(8123, "127.0.0.1");
