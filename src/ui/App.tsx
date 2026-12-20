import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { ApiError, createApiClient, type LineSummary } from "./api.ts";
import { ChatForm, ChatThread, LineBoard } from "./components.tsx";
import { canSend, chatReducer, initialChatState } from "./state.ts";

export default function App() {
  const api = useMemo(() => createApiClient(), []);
  const [lines, setLines] = useState<LineSummary[]>([]);
  const [linesLoading, setLinesLoading] = useState(true);
  const [linesError, setLinesError] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [retrievedAt, setRetrievedAt] = useState("");
  const [chat, dispatch] = useReducer(chatReducer, undefined, initialChatState);
  const endRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadLines = useCallback(async () => {
    setLinesLoading(true);
    setLinesError("");
    try {
      const data = await api.fetchLines();
      if (!mountedRef.current) return;
      setLines(data.lines);
      setSourceUrl(data.sourceUrl);
      setRetrievedAt(data.retrievedAt);
    } catch (error) {
      if (!mountedRef.current) return;
      const message = error instanceof ApiError ? error.message : "unexpected error";
      setLinesError(`Live status unavailable: ${message}`);
    } finally {
      if (mountedRef.current) setLinesLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void loadLines();
  }, [loadLines]);

  useEffect(() => endRef.current?.scrollIntoView({ behavior: "smooth" }), [chat.messages]);

  const send = useCallback(
    async (question: string) => {
      const trimmed = question.trim();
      if (trimmed === "" || chat.busy) return;
      dispatch({ type: "send-started", question: trimmed });
      try {
        const reply = await api.postChat(trimmed);
        if (!mountedRef.current) return;
        dispatch({ type: "send-succeeded", reply });
      } catch (error) {
        if (!mountedRef.current) return;
        const message = error instanceof ApiError ? error.message : "unexpected error";
        dispatch({ type: "send-failed", message });
      }
    },
    [api, chat.busy],
  );

  return (
    <main>
      <header>
        <h1>Transit Support</h1>
        <p>Live line status, answered with sources. If I cannot ground an answer, I hand over to a human.</p>
      </header>
      <LineBoard
        lines={lines}
        loading={linesLoading}
        error={linesError}
        sourceUrl={sourceUrl}
        retrievedAt={retrievedAt}
        onAsk={(question) => void send(question)}
        onRetry={() => void loadLines()}
      />
      <ChatThread messages={chat.messages} busy={chat.busy} />
      <div ref={endRef} />
      <ChatForm
        input={chat.input}
        canSend={canSend(chat)}
        onInputChange={(value) => dispatch({ type: "input-changed", value })}
        onSubmit={() => void send(chat.input)}
      />
    </main>
  );
}
