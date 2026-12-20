// Typed presentational components for the transit support UI.

import { useState, type FormEvent } from "react";
import type { LineSummary } from "./api.ts";
import { filterLines, formatRetrievedAt, severityTone, summariseLines, type ChatMessage } from "./state.ts";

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

export function MessageBubble({ message, onAsk }: { message: ChatMessage; onAsk?: (q: string) => void }) {
  return (
    <div className={`bubble ${message.role}`}>
      <p>{message.text}</p>
      {message.meta !== undefined && <small>{message.meta}</small>}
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
    <section aria-label="Chat" className="chat" aria-live="polite" aria-busy={busy}>
      {messages.map((message) => (
        <MessageBubble key={message.id} message={message} onAsk={onAsk} />
      ))}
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
