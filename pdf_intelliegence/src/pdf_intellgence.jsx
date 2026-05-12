import { useState, useEffect, useRef, useCallback } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

const API_BASE    = import.meta.env.VITE_PDF_INTELLIGENCE_URL;;
const ANON_HEADER = "X-Anon-ID";
const STORAGE_KEY = "pdf_anon_id";
console.log(API_BASE);
const STATUS_CONFIG = {
  CREATED:    { label: "Created",    color: "#5c6370", pulse: false },
  UPLOADED:   { label: "Uploaded",   color: "#5c6370", pulse: false },
  PROCESSING: { label: "Processing", color: "#f0a84a", pulse: true  },
  PARSING:    { label: "Parsing",    color: "#f0a84a", pulse: true  },
  CHUNKING:   { label: "Chunking",   color: "#f0a84a", pulse: true  },
  EMBEDDING:  { label: "Embedding",  color: "#f0a84a", pulse: true  },
  CHAT_READY: { label: "Chat Ready", color: "#38bdf8", pulse: false },
  ANALYZING:  { label: "Analysing",  color: "#c084fc", pulse: true  },
  COMPLETED:  { label: "Completed",  color: "#4ade80", pulse: false },
  FAILED:     { label: "Failed",     color: "#f87171", pulse: false },
};

const CHAT_ENABLED   = new Set(["CHAT_READY", "ANALYZING", "COMPLETED"]);
const ANALYSIS_READY = new Set(["COMPLETED"]);
const SHOULD_POLL    = new Set(["CREATED", "UPLOADED", "PROCESSING", "PARSING", "CHUNKING", "EMBEDDING", "ANALYZING"]);

// Backoff schedule — starts at 30s, caps at 120s
const POLL_INTERVALS   = [30000, 45000, 60000, 90000, 120000];
const MAX_INTERVAL_IDX = POLL_INTERVALS.length - 1;

const unwrap = (res) => res?.data ?? res;

export default function PDFIntelligence() {
  const [userId,         setUserId]         = useState(null);
  const [sessionLoading, setSessionLoading] = useState(true);
  const [documents,      setDocuments]      = useState([]);
  const [selectedId,     setSelectedId]     = useState(null);
  const [messages,       setMessages]       = useState({});
  const [input,          setInput]          = useState("");
  const [chatLoading,    setChatLoading]    = useState(false);
  const [uploading,      setUploading]      = useState(false);
  const [dragOver,       setDragOver]       = useState(false);
  const [panel,          setPanel]          = useState(null);
  const [insights,       setInsights]       = useState([]);
  const [panelLoading,   setPanelLoading]   = useState(false);

  const pollingRef      = useRef({});
  const pollAttemptsRef = useRef({});
  const userIdRef       = useRef(null);
  const fileInputRef    = useRef(null);
  const messagesEnd     = useRef(null);

  const selectedDoc = documents.find(d => d.document_id === selectedId);
  const docMessages = messages[selectedId] || [];
  const canChat     = selectedDoc && CHAT_ENABLED.has(selectedDoc.status);
  const canAnalysis = selectedDoc && ANALYSIS_READY.has(selectedDoc.status);

  // ── Fonts ─────────────────────────────────────────────────────────
  useEffect(() => {
    const link = document.createElement("link");
    link.rel   = "stylesheet";
    link.href  = "https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=DM+Sans:wght@300;400;500&family=JetBrains+Mono:wght@400;500&display=swap";
    document.head.appendChild(link);
    return () => document.head.removeChild(link);
  }, []);

  // ── API helper ────────────────────────────────────────────────────
  const api = useCallback(async (path, opts = {}) => {
    const headers = { ...opts.headers };
    if (userIdRef.current) headers[ANON_HEADER] = userIdRef.current;
    if (!(opts.body instanceof FormData)) headers["Content-Type"] = "application/json";

    const res = await fetch(`${API_BASE}${path}`, { ...opts, headers });

    // Sync if server returns a different anon_id
    const returnedId = res.headers.get(ANON_HEADER);
    if (returnedId && returnedId !== userIdRef.current) {
      localStorage.setItem(STORAGE_KEY, returnedId);
      userIdRef.current = returnedId;
      setUserId(returnedId);
    }

    if (!res.ok) throw new Error(res.status);
    return res.json();
  }, []);

  // ── Session ───────────────────────────────────────────────────────
  useEffect(() => {
    (async () => {
      try {
        const stored  = localStorage.getItem(STORAGE_KEY);
        const headers = { "Content-Type": "application/json" };
        if (stored) headers[ANON_HEADER] = stored;

        const res      = await fetch(`${API_BASE}/session`, { headers });
        const serverId = res.headers.get(ANON_HEADER);
        const data     = await res.json();
        const uid      = unwrap(data)?.user_id ?? serverId ?? stored;

        localStorage.setItem(STORAGE_KEY, uid);
        userIdRef.current = uid;
        setUserId(uid);
      } catch {
        const fallback = localStorage.getItem(STORAGE_KEY)
          ?? `guest_${Math.random().toString(36).slice(2, 9)}`;
        localStorage.setItem(STORAGE_KEY, fallback);
        userIdRef.current = fallback;
        setUserId(fallback);
      } finally {
        setSessionLoading(false);
      }
    })();
  }, []);

  // ── Load documents ────────────────────────────────────────────────
  useEffect(() => {
    if (!userId) return;
    api("/documents")
      .then(d => setDocuments(Array.isArray(unwrap(d)) ? unwrap(d) : []))
      .catch(() => {});
  }, [userId, api]);

  // ── Polling — exponential backoff + visibility pause ──────────────
  const pollOnce = useCallback(async (docId) => {
    try {
      const data    = await api(`/documents/${docId}`);
      const updated = unwrap(data);
      setDocuments(prev => prev.map(d => d.document_id === docId ? updated : d));

      if (!SHOULD_POLL.has(updated.status)) {
        clearTimeout(pollingRef.current[docId]);
        delete pollingRef.current[docId];
        delete pollAttemptsRef.current[docId];
        return;
      }

      const attempts = pollAttemptsRef.current[docId] || 0;
      const delay    = POLL_INTERVALS[Math.min(attempts, MAX_INTERVAL_IDX)];
      pollAttemptsRef.current[docId] = attempts + 1;

      pollingRef.current[docId] = setTimeout(() => {
        if (document.visibilityState === "visible") {
          pollOnce(docId);
        } else {
          const onVisible = () => {
            document.removeEventListener("visibilitychange", onVisible);
            pollOnce(docId);
          };
          document.addEventListener("visibilitychange", onVisible);
        }
      }, delay);

    } catch {
      // Back off more aggressively on error
      const attempts = pollAttemptsRef.current[docId] || 0;
      const delay    = POLL_INTERVALS[Math.min(attempts + 2, MAX_INTERVAL_IDX)];
      pollAttemptsRef.current[docId] = attempts + 1;
      pollingRef.current[docId] = setTimeout(() => pollOnce(docId), delay);
    }
  }, [api]);

  const startPoll = useCallback((docId) => {
    if (pollingRef.current[docId]) return;
    pollAttemptsRef.current[docId] = 0;
    pollingRef.current[docId] = setTimeout(() => pollOnce(docId), 30000);
  }, [pollOnce]);

  useEffect(() => {
    documents.forEach(d => { if (SHOULD_POLL.has(d.status)) startPoll(d.document_id); });
  }, [documents, startPoll]);

  // Resume polling when tab becomes visible again
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        documents.forEach(d => {
          if (SHOULD_POLL.has(d.status) && !pollingRef.current[d.document_id]) {
            startPoll(d.document_id);
          }
        });
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [documents, startPoll]);

  useEffect(() => () => {
    Object.values(pollingRef.current).forEach(clearTimeout);
  }, []);

  // ── Scroll chat ───────────────────────────────────────────────────
  useEffect(() => {
    messagesEnd.current?.scrollIntoView({ behavior: "smooth" });
  }, [docMessages.length]);

  // ── Upload ────────────────────────────────────────────────────────
  const handleUpload = async (file) => {
    if (!file?.name?.toLowerCase().endsWith(".pdf")) return;
    setUploading(true);
    const form = new FormData();
    form.append("file", file);
    try {
      const headers = {};
      if (userIdRef.current) headers[ANON_HEADER] = userIdRef.current;
      const res  = await fetch(`${API_BASE}/documents/upload`, { method: "POST", headers, body: form });
      const data = await res.json();
      const doc  = { ...unwrap(data), file_name: file.name };
      setDocuments(prev => [doc, ...prev]);
      setSelectedId(doc.document_id);
      setPanel(null);
      startPoll(doc.document_id);
    } catch {}
    finally { setUploading(false); }
  };

  // ── Ask ───────────────────────────────────────────────────────────
  const handleAsk = async () => {
    if (!input.trim() || !selectedId || chatLoading || !canChat) return;
    const q = input.trim();
    setInput("");
    setMessages(p => ({ ...p, [selectedId]: [...(p[selectedId] || []), { role: "user", content: q }] }));
    setChatLoading(true);
    try {
      const data = await api(`/documents/${selectedId}/ask`, {
        method: "POST",
        body: JSON.stringify({ question: q }),
      });
      const res = unwrap(data);
      setMessages(p => ({
        ...p,
        [selectedId]: [...(p[selectedId] || []), { role: "assistant", content: res.answer, sources: res.sources }],
      }));
    } catch {
      setMessages(p => ({
        ...p,
        [selectedId]: [...(p[selectedId] || []), { role: "assistant", content: "Failed to get a response. Please try again.", error: true }],
      }));
    } finally { setChatLoading(false); }
  };

  // ── Insights ──────────────────────────────────────────────────────
  const openInsights = async () => {
    if (!selectedId) return;
    setPanel("insights");
    setPanelLoading(true);
    try {
      const data = await api(`/documents/${selectedId}/insights`);
      setInsights(Array.isArray(unwrap(data)) ? unwrap(data) : []);
    } catch {}
    finally { setPanelLoading(false); }
  };

  // ── Render ────────────────────────────────────────────────────────
  if (sessionLoading) return <div style={S.loader}>Initialising session…</div>;

  return (
    <div style={S.shell}>
      <style>{CSS}</style>

      {/* Sidebar */}
      <aside style={S.sidebar}>
        <div style={S.sidebarHead}>
          <div style={S.logo}>PDF Intelligence</div>
          <div style={S.uid}>{userId?.slice(0, 20)}…</div>
        </div>

        <div
          style={{ ...S.uploadZone, ...(dragOver ? S.uploadZoneHover : {}), ...(uploading ? S.uploadZoneActive : {}) }}
          onDragOver={e => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={e => { e.preventDefault(); setDragOver(false); handleUpload(e.dataTransfer.files[0]); }}
          onClick={() => fileInputRef.current?.click()}
        >
          <input ref={fileInputRef} type="file" accept=".pdf" style={{ display: "none" }}
            onChange={e => handleUpload(e.target.files[0])} />
          {uploading
            ? <div style={{ color: "#f0a84a", fontSize: "13px" }}>Uploading…</div>
            : <>
                <div style={{ fontSize: "20px", marginBottom: "6px", color: "#2e2e34" }}>↑</div>
                <div style={{ fontSize: "12px", color: "#4b4a47" }}>Drop PDF or click to upload</div>
              </>
          }
        </div>

        <div style={S.docList}>
          {documents.length === 0 && <div style={S.emptyList}>No documents yet</div>}
          {documents.map(doc => {
            const cfg    = STATUS_CONFIG[doc.status] || STATUS_CONFIG.CREATED;
            const active = doc.document_id === selectedId;
            return (
              <div key={doc.document_id}
                onClick={() => { setSelectedId(doc.document_id); setPanel(null); }}
                style={{ ...S.docItem, ...(active ? S.docItemActive : {}) }}
              >
                <div style={{ ...S.docName, color: active ? "#f0ede6" : "#7a7672" }}>
                  {(doc.file_name || doc.document_id).replace(/\.pdf$/i, "").slice(0, 30)}
                </div>
                <div style={S.statusRow}>
                  <div style={{ ...S.dot, background: cfg.color, animation: cfg.pulse ? "pulseDot 1.5s ease-in-out infinite" : "none" }} />
                  <span style={{ ...S.statusLabel, color: cfg.color }}>{cfg.label}</span>
                  {doc.document_type && <span style={S.docType}>{doc.document_type}</span>}
                </div>
              </div>
            );
          })}
        </div>
      </aside>

      {/* Main */}
      <main style={S.main}>
        {!selectedDoc ? (
          <div style={S.emptyMain}>
            <div style={S.emptyTitle}>Select a document</div>
            <div style={S.emptySubtitle}>Upload a PDF or choose one from the sidebar to begin</div>
          </div>
        ) : (
          <>
            <div style={S.docHeader}>
              <div>
                <div style={S.docHeaderName}>
                  {(selectedDoc.file_name || "Document").replace(/\.pdf$/i, "")}
                </div>
                <div style={S.statusRow}>
                  {(() => {
                    const cfg = STATUS_CONFIG[selectedDoc.status] || STATUS_CONFIG.CREATED;
                    return <>
                      <div style={{ ...S.dot, background: cfg.color, animation: cfg.pulse ? "pulseDot 1.5s ease-in-out infinite" : "none" }} />
                      <span style={{ ...S.statusLabel, color: cfg.color }}>{cfg.label}</span>
                    </>;
                  })()}
                  {selectedDoc.category && <span style={S.docType}>{selectedDoc.category}</span>}
                </div>
              </div>

              <div style={S.actions}>
                {canAnalysis && (
                  <>
                    <button onClick={openInsights}
                      style={{ ...S.btn, ...(panel === "insights" ? S.btnActive : {}) }}>
                      Key Insights
                    </button>
                    <button onClick={() => setPanel(panel === "summary" ? null : "summary")}
                      style={{ ...S.btn, ...(panel === "summary" ? S.btnActive : {}) }}>
                      Summary
                    </button>
                  </>
                )}
                {selectedDoc.status === "ANALYZING" && (
                  <div style={S.analyzingBadge}>Analysing document…</div>
                )}
                {!canChat && selectedDoc.status !== "FAILED" && (
                  <div style={S.processingBadge}>
                    <div style={{ ...S.dot, background: "#f0a84a", animation: "pulseDot 1.5s ease-in-out infinite", marginRight: "6px" }} />
                    Processing
                  </div>
                )}
              </div>
            </div>

            {SHOULD_POLL.has(selectedDoc.status) && (
              <div style={S.progressTrack}>
                <div style={S.progressBar} className="progressBar" />
              </div>
            )}

            <div style={S.messages}>
              {!canChat && selectedDoc.status !== "FAILED" && (
                <div style={S.waitingState}>
                  <div style={S.waitingTitle}>Processing your document</div>
                  <div style={S.waitingSteps}>
                    {["PARSING", "CHUNKING", "EMBEDDING", "CHAT_READY"].map(s => {
                      const order   = ["CREATED","UPLOADED","PROCESSING","PARSING","CHUNKING","EMBEDDING","CHAT_READY","ANALYZING","COMPLETED"];
                      const current = order.indexOf(selectedDoc.status);
                      const step    = order.indexOf(s);
                      const done    = current > step;
                      const active  = current === step;
                      return (
                        <div key={s} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "8px 0" }}>
                          <div style={{
                            width: "20px", height: "20px", borderRadius: "50%", flexShrink: 0,
                            background: done ? "#4ade80" : active ? "#f0a84a" : "#1e1e24",
                            border: `1px solid ${done ? "#4ade80" : active ? "#f0a84a" : "#252529"}`,
                            display: "flex", alignItems: "center", justifyContent: "center",
                            fontSize: "10px", color: done || active ? "#0d0d0f" : "#3a3a3f",
                            animation: active ? "pulseDot 1.5s ease-in-out infinite" : "none",
                          }}>
                            {done ? "✓" : ""}
                          </div>
                          <span style={{ fontSize: "13px", color: done ? "#4ade80" : active ? "#f0a84a" : "#3a3a3f" }}>
                            {STATUS_CONFIG[s]?.label || s}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                  <div style={{ fontSize: "12px", color: "#3a3a3f", marginTop: "8px" }}>Chat will unlock at Chat Ready</div>
                </div>
              )}

              {selectedDoc.status === "FAILED" && (
                <div style={S.failedState}>
                  <div style={{ fontSize: "18px", marginBottom: "8px", color: "#f87171" }}>Processing failed</div>
                  <div style={{ fontSize: "13px", color: "#5c5a57" }}>Please re-upload the document to try again.</div>
                </div>
              )}

              {canChat && docMessages.length === 0 && (
                <div style={S.emptyChat}>
                  <div style={S.emptyChatTitle}>Ask anything about this document</div>
                  <div style={S.emptyChatSub}>
                    {selectedDoc.status === "ANALYZING"
                      ? "Summary and insights are being generated — you can already chat."
                      : "Answers are grounded strictly in the document's content."}
                  </div>
                  {selectedDoc.short_summary && (
                    <div style={S.summaryCard}>{selectedDoc.short_summary}</div>
                  )}
                </div>
              )}

              {docMessages.map((msg, i) => (
  <div key={i} style={{ display: "flex", justifyContent: msg.role === "user" ? "flex-end" : "flex-start", marginBottom: "12px" }}>
    <div style={{
      maxWidth: "80%", padding: "12px 16px", lineHeight: "1.65", fontSize: "14px",
      borderRadius: msg.role === "user" ? "14px 14px 4px 14px" : "14px 14px 14px 4px",
      background: msg.role === "user" ? "rgba(240,168,74,0.1)" : "#141417",
      border: `1px solid ${msg.role === "user" ? "rgba(240,168,74,0.18)" : "#1e1e24"}`,
      color: msg.error ? "#f87171" : "#ddd9d0",
      overflowX: "auto",   // allows table to scroll horizontally if wide
    }}>
      {msg.role === "user" ? (
        msg.content
      ) : (
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            table: ({ children }) => (
              <div style={{ overflowX: "auto", margin: "8px 0" }}>
                <table style={{
                  borderCollapse: "collapse",
                  width: "100%",
                  fontSize: "12px",
                  fontFamily: "'DM Sans', sans-serif",
                }}>
                  {children}
                </table>
              </div>
            ),
            thead: ({ children }) => (
              <thead style={{ background: "#1a1a1f" }}>{children}</thead>
            ),
            th: ({ children }) => (
              <th style={{
                border: "1px solid #252529",
                padding: "8px 12px",
                textAlign: "left",
                color: "#f0ede6",
                fontWeight: 500,
                whiteSpace: "nowrap",
              }}>
                {children}
              </th>
            ),
            td: ({ children }) => (
              <td style={{
                border: "1px solid #1e1e24",
                padding: "6px 12px",
                color: "#c8c5be",
                verticalAlign: "top",
              }}>
                {children}
              </td>
            ),
            tr: ({ children }) => (
              <tr style={{ borderBottom: "1px solid #1e1e24" }}>{children}</tr>
            ),
            code: ({ inline, children }) => (
              inline
                ? <code style={{ background: "#1a1a1f", padding: "2px 6px", borderRadius: "4px", fontSize: "12px", fontFamily: "'JetBrains Mono', monospace", color: "#f0a84a" }}>{children}</code>
                : <pre style={{ background: "#1a1a1f", padding: "12px", borderRadius: "8px", overflowX: "auto", fontSize: "12px", fontFamily: "'JetBrains Mono', monospace", color: "#f0ede6", margin: "8px 0" }}><code>{children}</code></pre>
            ),
            strong: ({ children }) => (
              <strong style={{ color: "#f0ede6", fontWeight: 500 }}>{children}</strong>
            ),
            p: ({ children }) => (
              <p style={{ margin: "0 0 8px 0", lineHeight: "1.65" }}>{children}</p>
            ),
            ul: ({ children }) => (
              <ul style={{ paddingLeft: "20px", margin: "4px 0 8px" }}>{children}</ul>
            ),
            ol: ({ children }) => (
              <ol style={{ paddingLeft: "20px", margin: "4px 0 8px" }}>{children}</ol>
            ),
            li: ({ children }) => (
              <li style={{ margin: "3px 0", color: "#c8c5be" }}>{children}</li>
            ),
            h1: ({ children }) => <h1 style={{ fontSize: "16px", fontWeight: 500, color: "#f0ede6", margin: "12px 0 6px" }}>{children}</h1>,
            h2: ({ children }) => <h2 style={{ fontSize: "15px", fontWeight: 500, color: "#f0ede6", margin: "10px 0 6px" }}>{children}</h2>,
            h3: ({ children }) => <h3 style={{ fontSize: "14px", fontWeight: 500, color: "#f0ede6", margin: "8px 0 4px" }}>{children}</h3>,
            blockquote: ({ children }) => (
              <blockquote style={{ borderLeft: "3px solid #f0a84a", paddingLeft: "12px", margin: "8px 0", color: "#7a7672" }}>{children}</blockquote>
            ),
          }}
        >
          {msg.content}
        </ReactMarkdown>
      )}
    </div>
  </div>
))}

              {chatLoading && (
                <div style={{ display: "flex", gap: "5px", padding: "8px 4px" }}>
                  {[0, 1, 2].map(i => (
                    <div key={i} style={{ width: "6px", height: "6px", borderRadius: "50%", background: "#2e2e34", animation: `bounce 1.2s ease-in-out ${i * 0.2}s infinite` }} />
                  ))}
                </div>
              )}
              <div ref={messagesEnd} />
            </div>

            <div style={S.inputBar}>
              <textarea
                value={input}
                onChange={e => setInput(e.target.value)}
                onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleAsk(); } }}
                disabled={!canChat || chatLoading}
                placeholder={canChat ? "Ask a question… (Enter to send)" : "Waiting for document to be ready…"}
                rows={1}
                style={{ ...S.textarea, opacity: canChat ? 1 : 0.4, cursor: canChat ? "text" : "not-allowed" }}
              />
              <button
                onClick={handleAsk}
                disabled={!canChat || !input.trim() || chatLoading}
                style={{
                  ...S.sendBtn,
                  background: canChat && input.trim() ? "#f0a84a" : "#1a1a1f",
                  color: canChat && input.trim() ? "#0d0d0f" : "#2e2e34",
                  cursor: canChat && input.trim() ? "pointer" : "default",
                }}
              >
                Send
              </button>
            </div>
          </>
        )}
      </main>

      {/* Side panel */}
      {panel && (
        <aside style={S.panel}>
          <div style={S.panelHead}>
            <span style={S.panelTitle}>{panel === "insights" ? "Key Insights" : "Summary"}</span>
            <button onClick={() => setPanel(null)} style={S.closeBtn}>×</button>
          </div>
          <div style={S.panelBody}>
            {panelLoading ? (
              <div style={{ color: "#4b4a47", fontSize: "13px" }}>Loading…</div>
            ) : panel === "insights" ? (
              insights.length === 0
                ? <div style={{ color: "#3a3a3f", fontSize: "13px" }}>No insights found.</div>
                : insights.map((item, i) => (
                    <div key={i} style={S.insightCard}>
                      <span style={S.insightNum}>{String(i + 1).padStart(2, "0")}</span>
                      <span style={{ fontSize: "13px", lineHeight: "1.65", color: "#c8c5be" }}>
                        {item?.insight ?? item}
                      </span>
                    </div>
                  ))
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                {selectedDoc?.short_summary && (
                  <div style={S.summaryBlock}>
                    <div style={S.summaryBlockLabel}>Overview</div>
                    <div style={S.summaryBlockText}>{selectedDoc.short_summary}</div>
                  </div>
                )}
                {selectedDoc?.detailed_summary && (
                  <div style={S.summaryBlock}>
                    <div style={S.summaryBlockLabel}>Detailed</div>
                    <div style={S.summaryBlockText}>{selectedDoc.detailed_summary}</div>
                  </div>
                )}
                {selectedDoc?.document_type && (
                  <div style={S.summaryBlock}>
                    <div style={S.summaryBlockLabel}>Type</div>
                    <div style={S.summaryBlockText}>{selectedDoc.document_type}</div>
                  </div>
                )}
                {selectedDoc?.category && (
                  <div style={S.summaryBlock}>
                    <div style={S.summaryBlockLabel}>Category</div>
                    <div style={S.summaryBlockText}>
                      {selectedDoc.category}{selectedDoc.sub_category ? ` / ${selectedDoc.sub_category}` : ""}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}

const S = {
  shell:             { display: "flex", height: "100vh", background: "#0d0d0f", color: "#f0ede6", fontFamily: "'DM Sans', sans-serif", overflow: "hidden" },
  loader:            { display: "flex", alignItems: "center", justifyContent: "center", height: "100vh", background: "#0d0d0f", color: "#4b4a47", fontFamily: "'DM Sans', sans-serif", fontSize: "14px" },
  sidebar:           { width: "268px", borderRight: "1px solid #1a1a1f", display: "flex", flexDirection: "column", flexShrink: 0 },
  sidebarHead:       { padding: "18px 20px 16px", borderBottom: "1px solid #1a1a1f" },
  logo:              { fontFamily: "'Instrument Serif', serif", fontSize: "19px", letterSpacing: "-0.01em", color: "#f0ede6" },
  uid:               { fontSize: "11px", color: "#2e2e34", fontFamily: "'JetBrains Mono', monospace", marginTop: "4px", letterSpacing: "0.02em" },
  uploadZone:        { margin: "14px", border: "1.5px dashed #1e1e24", borderRadius: "10px", padding: "18px", textAlign: "center", cursor: "pointer", transition: "all 0.2s" },
  uploadZoneHover:   { borderColor: "#f0a84a", background: "rgba(240,168,74,0.04)" },
  uploadZoneActive:  { borderColor: "rgba(240,168,74,0.4)", background: "rgba(240,168,74,0.04)" },
  docList:           { flex: 1, overflowY: "auto", padding: "0 8px 12px" },
  emptyList:         { textAlign: "center", color: "#252529", fontSize: "12px", padding: "28px 0" },
  docItem:           { padding: "10px 12px", borderRadius: "8px", cursor: "pointer", marginBottom: "2px", border: "1px solid transparent", transition: "all 0.15s" },
  docItemActive:     { background: "#141417", border: "1px solid #1e1e24" },
  docName:           { fontSize: "13px", fontWeight: 500, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
  statusRow:         { display: "flex", alignItems: "center", gap: "6px", marginTop: "4px" },
  dot:               { width: "6px", height: "6px", borderRadius: "50%", flexShrink: 0 },
  statusLabel:       { fontSize: "11px", fontFamily: "'JetBrains Mono', monospace", letterSpacing: "0.02em" },
  docType:           { fontSize: "11px", color: "#2e2e34", borderLeft: "1px solid #1e1e24", paddingLeft: "6px" },
  main:              { flex: 1, display: "flex", flexDirection: "column", minWidth: 0 },
  emptyMain:         { flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "8px" },
  emptyTitle:        { fontFamily: "'Instrument Serif', serif", fontSize: "28px", color: "#1e1e24" },
  emptySubtitle:     { fontSize: "13px", color: "#252529" },
  docHeader:         { padding: "16px 24px", borderBottom: "1px solid #1a1a1f", display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0 },
  docHeaderName:     { fontFamily: "'Instrument Serif', serif", fontSize: "18px", letterSpacing: "-0.01em" },
  actions:           { display: "flex", gap: "8px", alignItems: "center" },
  btn:               { padding: "7px 14px", fontSize: "12px", fontFamily: "'DM Sans', sans-serif", fontWeight: 500, borderRadius: "6px", border: "1px solid #252529", background: "transparent", color: "#7a7672", cursor: "pointer", transition: "all 0.15s" },
  btnActive:         { background: "rgba(240,168,74,0.1)", borderColor: "rgba(240,168,74,0.3)", color: "#f0a84a" },
  analyzingBadge:    { padding: "6px 12px", fontSize: "11px", fontFamily: "'JetBrains Mono', monospace", color: "#c084fc", border: "1px solid rgba(192,132,252,0.2)", borderRadius: "6px" },
  processingBadge:   { display: "flex", alignItems: "center", padding: "6px 12px", fontSize: "11px", fontFamily: "'JetBrains Mono', monospace", color: "#f0a84a", border: "1px solid rgba(240,168,74,0.2)", borderRadius: "6px" },
  progressTrack:     { height: "1px", background: "#1a1a1f", flexShrink: 0 },
  progressBar:       { height: "1px", background: "linear-gradient(90deg, transparent, #f0a84a, transparent)", width: "40%" },
  messages:          { flex: 1, overflowY: "auto", padding: "28px 28px 8px" },
  waitingState:      { display: "flex", flexDirection: "column", alignItems: "center", paddingTop: "60px" },
  waitingTitle:      { fontFamily: "'Instrument Serif', serif", fontSize: "22px", color: "#3a3a3f", marginBottom: "24px" },
  waitingSteps:      { display: "flex", flexDirection: "column", gap: "2px", minWidth: "240px" },
  failedState:       { display: "flex", flexDirection: "column", alignItems: "center", padding: "60px 0" },
  emptyChat:         { display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", paddingTop: "80px" },
  emptyChatTitle:    { fontFamily: "'Instrument Serif', serif", fontSize: "26px", color: "#2e2e34", marginBottom: "8px" },
  emptyChatSub:      { fontSize: "13px", color: "#3a3a3f", maxWidth: "360px" },
  summaryCard:       { marginTop: "24px", padding: "16px 20px", background: "#141417", border: "1px solid #1e1e24", borderRadius: "10px", fontSize: "13px", lineHeight: "1.7", color: "#6e6b65", maxWidth: "480px", fontStyle: "italic", textAlign: "left" },
  inputBar:          { padding: "16px 24px 20px", borderTop: "1px solid #1a1a1f", display: "flex", gap: "10px", flexShrink: 0 },
  textarea:          { flex: 1, background: "#111114", border: "1px solid #1e1e24", borderRadius: "10px", padding: "12px 16px", color: "#f0ede6", fontSize: "14px", fontFamily: "'DM Sans', sans-serif", resize: "none", outline: "none", lineHeight: "1.5", transition: "border-color 0.15s" },
  sendBtn:           { padding: "12px 20px", borderRadius: "10px", border: "none", fontSize: "13px", fontWeight: 600, fontFamily: "'DM Sans', sans-serif", transition: "all 0.15s", flexShrink: 0 },
  panel:             { width: "300px", borderLeft: "1px solid #1a1a1f", display: "flex", flexDirection: "column", flexShrink: 0 },
  panelHead:         { padding: "16px 20px", borderBottom: "1px solid #1a1a1f", display: "flex", alignItems: "center", justifyContent: "space-between" },
  panelTitle:        { fontFamily: "'Instrument Serif', serif", fontSize: "16px" },
  closeBtn:          { background: "none", border: "none", color: "#4b4a47", cursor: "pointer", fontSize: "20px", lineHeight: 1, padding: "0" },
  panelBody:         { flex: 1, overflowY: "auto", padding: "16px 20px", display: "flex", flexDirection: "column", gap: "8px" },
  insightCard:       { display: "flex", gap: "10px", padding: "12px", background: "#111114", borderRadius: "8px", border: "1px solid #1a1a1f" },
  insightNum:        { fontSize: "11px", color: "#f0a84a", fontFamily: "'JetBrains Mono', monospace", flexShrink: 0, paddingTop: "2px" },
  summaryBlock:      { display: "flex", flexDirection: "column", gap: "4px" },
  summaryBlockLabel: { fontSize: "10px", color: "#2e2e34", fontFamily: "'JetBrains Mono', monospace", letterSpacing: "0.08em", textTransform: "uppercase" },
  summaryBlockText:  { fontSize: "13px", lineHeight: "1.65", color: "#8a8680" },
};

const CSS = `
  @keyframes pulseDot { 0%,100%{opacity:1} 50%{opacity:0.25} }
  @keyframes bounce   { 0%,80%,100%{transform:translateY(0)} 40%{transform:translateY(-5px)} }
  @keyframes progress { 0%{margin-left:-40%} 100%{margin-left:100%} }
  .progressBar { animation: progress 1.8s ease-in-out infinite; }
  *::-webkit-scrollbar       { width:3px; }
  *::-webkit-scrollbar-track { background:transparent; }
  *::-webkit-scrollbar-thumb { background:#1e1e24; border-radius:2px; }
  textarea:focus { border-color: #252529 !important; }
  textarea::placeholder { color: #2e2e34; }
`;