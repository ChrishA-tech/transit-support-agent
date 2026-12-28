import type { LineDoc } from "./types.ts";

const STOP = new Set([
  "the", "a", "an", "is", "are", "there", "on", "of", "to", "in", "for",
  "what", "how", "any", "please", "today", "now", "running", "line",
  "lines", "service", "services", "status", "tube", "train", "trains",
  "delay", "delays", "delayed", "disruption", "disruptions", "problem",
  "problems", "issue", "issues", "good", "well", "ok", "okay",
]);

export function tokenise(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    .filter((token) => token.length > 1 && !STOP.has(token));
}

// Small edit-distance tolerance so one typo in a line name still retrieves it.
function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const next = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = row[j];
      row[j] = next;
    }
  }
  return row[b.length];
}

export interface ScoredDoc {
  doc: LineDoc;
  score: number;
  nameMatch: boolean;
}

// Deterministic BM25-style retrieval over the live line documents, with a
// strong exact-name boost because customers usually name the line they mean.
const ALIASES: Record<string, string> = { lizzy: "elizabeth" };

export function retrieve(query: string, docs: LineDoc[], limit = 3): ScoredDoc[] {
  const terms = tokenise(query).map((t) => ALIASES[t] ?? t);
  const docTerms = docs.map((doc) => tokenise(doc.text));
  const avgLength = docTerms.reduce((sum, t) => sum + t.length, 0) / Math.max(docs.length, 1);
  const scored = docs.map((doc, index) => {
    const termsInDoc = docTerms[index];
    let score = 0;
    for (const term of terms) {
      const df = docTerms.filter((t) => t.includes(term)).length;
      if (df === 0) continue;
      const tf = termsInDoc.filter((t) => t === term).length;
      const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
      score += idf * ((tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (termsInDoc.length / avgLength))));
    }
    const nameTokens = tokenise(doc.name);
    const exactName = nameTokens.length > 0 && nameTokens.every((t) => terms.includes(t));
    const fuzzyName =
      !exactName &&
      nameTokens.some((t) => t.length >= 5 && terms.some((q) => editDistance(q, t) === 1));
    // Partial name, for example "Hammersmith" or "Waterloo": one distinctive
    // name token that no other line shares still names this line.
    const partialName =
      !exactName && !fuzzyName &&
      nameTokens.some(
        (t) => t.length >= 4 && terms.includes(t) &&
          docs.filter((d) => tokenise(d.name).includes(t)).length === 1,
      );
    if (exactName) score += 10;
    else if (fuzzyName) score += 6;
    else if (partialName) score += 8;
    return { doc, score: Number(score.toFixed(4)), nameMatch: exactName || fuzzyName || partialName };
  });
  return scored
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.doc.id.localeCompare(b.doc.id))
    .slice(0, limit);
}

/** True for a known short name, or a line-name word with one typo, such as "northen". */
export function isLineWord(word: string, names: Set<string>): boolean {
  return word in ALIASES || [...names].some((n) => n.length >= 5 && editDistance(word, n) === 1);
}
