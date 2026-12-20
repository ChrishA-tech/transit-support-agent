// Typed presentational components for the transit support UI.
//
// Each component takes explicit props and holds no fetch or state logic,
// so rendering stays a pure function of the data App passes in.

import type { FormEvent } from "react";
import type { LineSummary } from "./api.ts";
import type { ChatMessage } from "./state.ts";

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
  return (
    <section aria-label="Live line status">
      {error !== "" && (
        <p role="alert" className="error">
          {error}{" "}
          <button type="button" onClick={onRetry}>
            Retry
          </button>
        </p>
      )}
      {error === "" && loading && <p>Loading live line status...</p>}
      {error === "" && !loading && lines.length === 0 && <p>No live lines were returned.</p>}
      <ul className="lines">
        {lines.map((line) => (
          <li key={line.id}>
            <button type="button" onClick={() => onAsk(`Is the ${line.name} line running well?`)}>
              <span>{line.name}</span>
              <strong data-severity={line.severity}>{line.status}</strong>
            </button>
          </li>
        ))}
      </ul>
      {retrievedAt !== "" && (
        <p>
          <small>
            Source: {sourceUrl} - retrieved {retrievedAt}
          </small>
        </p>
      )}
    </section>
  );
}

export interface MessageBubbleProps {
  message: ChatMessage;
}

export function MessageBubble({ message }: MessageBubbleProps) {
  return (
    <div className={`bubble ${message.role}`}>
      <p>{message.text}</p>
      {message.meta !== undefined && <small>{message.meta}</small>}
    </div>
  );
}

export interface ChatThreadProps {
  messages: ChatMessage[];
  busy: boolean;
}

export function ChatThread({ messages, busy }: ChatThreadProps) {
  return (
    <section aria-label="Chat" className="chat" aria-live="polite">
      {messages.map((message) => (
        <MessageBubble key={message.id} message={message} />
      ))}
      {busy && <p className="bubble agent">Checking live status...</p>}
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
        placeholder="Any delays on the Victoria line?"
        onChange={(event) => onInputChange(event.target.value)}
      />
      <button type="submit" disabled={!canSend}>
        Send
      </button>
    </form>
  );
}
