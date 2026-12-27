// Typed presentational components for the transit support UI.

import { useState, type FormEvent } from "react";
import type { LineSummary } from "./api.ts";
import {
  explainDecision, filterLines, formatRetrievedAt, handoverSummary, severityTone, summariseLines,
  type ChatMessage, type Evidence,
} from "./state.ts";

export interface LineBoardProps {
  lines: LineSummary[];
  loading: boolean;
  error: string;
  sourceUrl: string;
  retrievedAt: string;
  onAsk: (question: string) => void;
  onRetry: () => void;
}

export function LineBoard({ lines, loading, error, sourceUrl, retrievedAt, onAsk, onRetry }: LineBoardProps) {
  const [query, setQuery] = useState("");
  const summary = summariseLines(lines);
  const visible = filterLines(lines, query);
  return (
    <section aria-label="Live line status" className="panel board">
      <div className="panel-head">
        <h2>Live network</h2>
        {retrievedAt !== "" && <span className="updated">Updated {formatRetrievedAt(retrievedAt)}</span>}
      </div>
      {lines.length > 0 && (
        <div className="kpis" role="status">
          <div><strong>{summary.total}</strong><span>lines tracked</span></div>
          <div><strong>{summary.good}</strong><span>good service</span></div>
          <div className={summary.disrupted > 0 ? "kpi-alert" : ""}><strong>{summary.disrupted}</strong><span>disrupted</span></div>
        </div>
      )}
      <label className="search-label" htmlFor="line-search">Filter lines</label>
      <input
        id="line-search"
        className="search"
        value={query}
        placeholder="Search line, mode or status"
        onChange={(event) => setQuery(event.target.value)}
      />
      {error !== "" && (
        <p role="alert" className="error">
          {error}{" "}
          <button type="button" onClick={onRetry}>Retry</button>
        </p>
      )}
      {error === "" && loading && <p className="muted">Loading live line status...</p>}
      {error === "" && !loading && lines.length === 0 && <p className="muted">No live lines were returned.</p>}
      {lines.length > 0 && visible.length === 0 && <p className="muted">No lines match that filter.</p>}
      <ul className="lines">
        {visible.map((line) => (
          <li key={line.id}>
            <button type="button" onClick={() => onAsk(`Is the ${line.name} line running well?`)}>
              <span className="line-name">{line.name}<small>{line.mode}</small></span>
              <span className={`pill pill-${severityTone(line)}`}>{line.status}</span>
            </button>
          </li>
        ))}
      </ul>
      {sourceUrl !== "" && (
        <p className="source">
          Source: <a href={sourceUrl} target="_blank" rel="noreferrer">TfL live line status</a>
          {retrievedAt !== "" ? ` - retrieved ${formatRetrievedAt(retrievedAt)}` : ""}
        </p>
      )}
    </section>
  );
}

export function EvidencePanel({ evidence }: { evidence: Evidence }) {
  const best = Math.max(...evidence.retrieved.map((r) => r.score), 0);
  return (
    <details className="evidence">
      <summary>How this was checked</summary>
      <p>{explainDecision(evidence)}</p>
      {evidence.citations.length > 0 && (
        <ul aria-label="Statuses quoted">
          {evidence.citations.map((c) => (
            <li key={c.lineId}>
              {c.lineName}: <strong>{c.status}</strong>,{" "}
              <a href={c.sourceUrl} target="_blank" rel="noreferrer">live feed</a> at {formatRetrievedAt(c.retrievedAt)}
            </li>
          ))}
        </ul>
      )}
      {best > 0 && (
        <ul className="scores" aria-label="Lines considered">
          {evidence.retrieved.map((r) => (
            <li key={r.lineId}>
              <span>{r.lineId}</span>
              <span className="bar" aria-hidden="true"><i style={{ width: `${(100 * r.score) / best}%` }} /></span>
              <span>{r.score.toFixed(1)}</span>
            </li>
          ))}
        </ul>
      )}
      <p>{evidence.modelUsed === "deterministic" ? "Written by fixed rules, with no language model." : `Reworded by ${evidence.modelUsed}; the status was checked word for word.`}</p>
    </details>
  );
}

export function HandoverPanel({ messages }: { messages: ChatMessage[] }) {
  const [createdAt] = useState(() => new Date().toISOString());
  const [copied, setCopied] = useState("");
  const text = handoverSummary(messages, createdAt);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied("Copied");
    } catch {
      setCopied("Copying is blocked in this browser. Select the text instead.");
    }
  }
  return (
    <div className="handover">
      <label>
        Summary for the person taking over
        <textarea readOnly rows={5} value={text} />
      </label>
      <button type="button" onClick={() => void copy()}>Copy summary</button> <span role="status">{copied}</span>
    </div>
  );
}

export function MessageBubble({ message, onAsk }: { message: ChatMessage; onAsk?: (q: string) => void }) {
  return (
    <div className={`bubble ${message.role}`}>
      <p>{message.text}</p>
      {message.meta !== undefined && <small>{message.meta}</small>}
      {message.evidence && <EvidencePanel evidence={message.evidence} />}
      {message.suggestions && message.suggestions.length > 0 && onAsk && (
        <div className="suggestions">
          {message.suggestions.map((suggestion) => (
            <button key={suggestion} type="button" onClick={() => onAsk(suggestion)}>{suggestion}</button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ChatThread({ messages, busy, onAsk }: { messages: ChatMessage[]; busy: boolean; onAsk?: (q: string) => void }) {
  return (
    <section aria-label="Chat" className="chat" aria-live="polite" aria-busy={busy} tabIndex={0}>
      {messages.map((message) => (
        <MessageBubble key={message.id} message={message} onAsk={onAsk} />
      ))}
      {!busy && messages.at(-1)?.evidence?.action === "handover" && (
        <HandoverPanel key={messages.length} messages={messages} />
      )}
      {busy && <p className="bubble agent typing">Checking live status...</p>}
    </section>
  );
}

export interface ChatFormProps {
  input: string;
  canSend: boolean;
  onInputChange: (value: string) => void;
  onSubmit: () => void;
}

export function ChatForm({ input, canSend, onInputChange, onSubmit }: ChatFormProps) {
  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSubmit();
  }
  return (
    <form onSubmit={handleSubmit}>
      <label htmlFor="question">Your question</label>
      <input
        id="question"
        value={input}
        maxLength={500}
        autoComplete="off"
        placeholder="Any delays on the Victoria line?"
        onChange={(event) => onInputChange(event.target.value)}
      />
      <button type="submit" disabled={!canSend}>Send</button>
      <span className="char-count" aria-hidden="true">{input.length}/500</span>
    </form>
  );
}
