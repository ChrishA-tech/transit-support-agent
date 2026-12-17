import { useEffect, useRef, useState } from "react";

interface Line { id: string; name: string; mode: string; status: string; severity: number }
interface Message { role: "customer" | "agent" | "error"; text: string; meta?: string }

export default function App() {
  const [lines, setLines] = useState<Line[]>([]);
  const [linesError, setLinesError] = useState("");
  const [messages, setMessages] = useState<Message[]>([
    { role: "agent", text: "Hello. Ask me about any line and I will check its live status before answering." },
  ]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetch("/api/lines")
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json()).error ?? `HTTP ${r.status}`);
        return r.json();
      })
      .then((data) => setLines(data.lines))
      .catch((error: Error) => setLinesError(`Live status unavailable: ${error.message}`));
  }, []);

  useEffect(() => endRef.current?.scrollIntoView({ behavior: "smooth" }), [messages]);

  async function send(question: string) {
    const trimmed = question.trim();
    if (!trimmed || busy) return;
    setMessages((m) => [...m, { role: "customer", text: trimmed }]);
    setInput("");
    setBusy(true);
    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: trimmed }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
      setMessages((m) => [
        ...m,
        {
          role: "agent",
          text: data.answer,
          meta: `${data.action} - confidence ${data.confidence} - ${data.latencyMs} ms`,
        },
      ]);
    } catch (error) {
      setMessages((m) => [
        ...m,
        { role: "error", text: `Sorry, something went wrong: ${(error as Error).message}. Please try again.` },
      ]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <header>
        <h1>Transit Support</h1>
        <p>Live line status, answered with sources. If I cannot ground an answer, I hand over to a human.</p>
      </header>
      <section aria-label="Live line status">
        {linesError && <p role="alert" className="error">{linesError}</p>}
        {!linesError && lines.length === 0 && <p>Loading live line status...</p>}
        <ul className="lines">
          {lines.map((line) => (
            <li key={line.id}>
              <button type="button" onClick={() => send(`Is the ${line.name} line running well?`)}>
                <span>{line.name}</span>
                <strong data-severity={line.severity}>{line.status}</strong>
              </button>
            </li>
          ))}
        </ul>
      </section>
      <section aria-label="Chat" className="chat">
        {messages.map((message, index) => (
          <div key={index} className={`bubble ${message.role}`}>
            <p>{message.text}</p>
            {message.meta && <small>{message.meta}</small>}
          </div>
        ))}
        {busy && <p className="bubble agent">Checking live status...</p>}
        <div ref={endRef} />
      </section>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void send(input);
        }}
      >
        <label htmlFor="question">Your question</label>
        <input
          id="question"
          value={input}
          maxLength={500}
          placeholder="Any delays on the Victoria line?"
          onChange={(event) => setInput(event.target.value)}
        />
        <button type="submit" disabled={busy || input.trim() === ""}>Send</button>
      </form>
    </main>
  );
}
