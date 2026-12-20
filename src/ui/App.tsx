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

  useEffect(() => { if (chat.messages.length > 1) endRef.current?.scrollIntoView({ behavior: "smooth" }); }, [chat.messages]);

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
      <header className="hero">
        <p className="eyebrow">Live TfL data - cited answers - human handover</p>
        <h1>Transit Support</h1>
        <p className="lede">Live line status, answered with sources. If I cannot ground an answer in the live feed, I hand over to a human instead of guessing.</p>
        <ul className="trust">
          <li>No invented statuses</li>
          <li>Source and time on every answer</li>
          <li>Disruptions shown worst first</li>
        </ul>
      </header>
      <div className="layout">
      <LineBoard
        lines={lines}
        loading={linesLoading}
        error={linesError}
        sourceUrl={sourceUrl}
        retrievedAt={retrievedAt}
        onAsk={(question) => void send(question)}
        onRetry={() => void loadLines()}
      />
      <section className="panel chat-panel" aria-label="Ask about a line">
      <div className="panel-head"><h2>Ask about a line</h2></div>
      <ChatThread messages={chat.messages} busy={chat.busy} onAsk={(q) => void send(q)} />
      <div ref={endRef} />
      <ChatForm
        input={chat.input}
        canSend={canSend(chat)}
        onInputChange={(value) => dispatch({ type: "input-changed", value })}
        onSubmit={() => void send(chat.input)}
      />
      </section>
      </div>
      <footer>
        <p>Line status only. For fares, refunds, stations and journey planning, a human agent can help.</p>
        <p>Powered by TfL Open Data. Contains OS data © Crown copyright and database rights 2016 and Geomni UK Map data © and database rights [2019]. Not affiliated with or endorsed by Transport for London.</p>
      </footer>
    </main>
  );
}
