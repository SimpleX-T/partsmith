"use client";

import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addPart, analyze, applyFix, autoFix, CATALOG, getPart, hex, type Build, type Fix, type Part } from "@/core";
import { BuildSheet, type LiveQuote } from "@/components/BuildSheet";
import { IssuesPanel } from "@/components/IssuesPanel";
import { PartDrawer, type DrawerMode } from "@/components/PartDrawer";
import { PowerTree } from "@/components/PowerTree";
import { API_BASE, useCurrency } from "@/components/currency";
import { decodeBuild, designators, encodeBuild, fmtmA } from "@/components/model";
import { COMMON_CURRENCIES } from "@/core";

const EXAMPLES = [
  "Battery-powered weather station that posts temperature and humidity over WiFi, with a small OLED",
  "4WD robot car with obstacle avoidance on an 18650 pack",
  "Arduino Nano with an HC-SR04 and a 16x2 LCD for a parking sensor",
  "12V CNC plotter",
  "Solar LoRa soil moisture sensor for a farm",
  "Wearable heart-rate monitor with Bluetooth",
];

/** planning: waiting for the first build. refining: draft shown, AI still working. */
type Phase = "idle" | "planning" | "refining" | "done";
type AiResult = { build: Build; model?: string; notes?: string; steps: Array<{ fix: string }> };
interface LogLine { kind: "status" | "tool"; text: string }

const buyLinks = (p: Part) => {
  const k = encodeURIComponent(p.manufacturer === "Generic" ? p.name.split(" (")[0] : p.mpn);
  return { DigiKey: `https://www.digikey.com/en/products/result?keywords=${k}`, Mouser: `https://www.mouser.com/c/?q=${k}`, LCSC: `https://www.lcsc.com/search?q=${k}` };
};

export default function Workbench() {
  const [text, setText] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [log, setLog] = useState<LogLine[]>([]);
  const [build, setBuild] = useState<Build | null>(null);
  const [history, setHistory] = useState<Build[]>([]);
  const [source, setSource] = useState<{ kind: "ai" | "rules"; model?: string } | null>(null);
  const [notes, setNotes] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<DrawerMode>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [quotes, setQuotes] = useState<Record<string, LiveQuote>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const fx = useCurrency();
  // The rules draft as delivered; if the build still is this object, the user hasn't edited it.
  const draftRef = useRef<Build | null>(null);
  const buildRef = useRef<Build | null>(null);
  buildRef.current = build;
  const [aiReady, setAiReady] = useState<AiResult | null>(null);
  // Bumped when a plan replaces the whole build: the sheet remounts instead of sliding rows between unrelated builds.
  const [gen, setGen] = useState(0);

  const analysis = useMemo(() => (build ? analyze(build) : null), [build]);
  const refs = useMemo(() => (build ? designators(build) : {}), [build]);

  // Restore a shared build from the URL.
  useEffect(() => {
    const m = location.hash.match(/#b=([\w-]+)/);
    const b = m && decodeBuild(m[1]);
    if (b) { setBuild(b); setPhase("done"); setText(b.title); }
  }, []);
  useEffect(() => {
    if (build) window.history.replaceState(null, "", `#b=${encodeBuild(build)}`);
  }, [build]);

  // Live distributor prices (only when the server has keys).
  const ids = build ? [...new Set(build.items.map((i) => i.partId))].sort().join(",") : "";
  useEffect(() => {
    if (!ids) return;
    const ctl = new AbortController();
    fetch(`${API_BASE}/price?ids=${ids}`, { signal: ctl.signal }).then((r) => r.json()).then((j) => j.live && setQuotes((q) => ({ ...q, ...j.quotes }))).catch(() => {});
    return () => ctl.abort();
  }, [ids]);

  const commit = useCallback((next: Build) => {
    setBuild((prev) => { if (prev) setHistory((h) => [...h.slice(-30), prev]); return next; });
  }, []);
  const undo = useCallback(() => {
    setHistory((h) => { if (!h.length) return h; setBuild(h[h.length - 1]); return h.slice(0, -1); });
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "z" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) { e.preventDefault(); undo(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo]);

  async function run(prompt: string) {
    const t = prompt.trim();
    if (t.length < 3 || phase === "planning") return;
    abortRef.current?.abort();
    const ctl = new AbortController();
    abortRef.current = ctl;
    setText(t); setPhase("planning"); setLog([]); setNotes(null); setAiReady(null); draftRef.current = null;
    try {
      const res = await fetch(`${API_BASE}/plan`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: t }), signal: ctl.signal });
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({}));
        setLog([{ kind: "status", text: j.error ?? `Planner returned ${res.status}.` }]);
        setPhase(build ? "done" : "idle");
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const ev = JSON.parse(line);
          if (ev.type === "status" || ev.type === "tool") setLog((l) => [...l, { kind: ev.type, text: ev.text }]);
          if (ev.type === "result" && ev.draft) {
            draftRef.current = ev.build;
            setHistory([]); setBuild(ev.build); setGen((g) => g + 1); setSource({ kind: "rules" }); setPhase("refining");
          } else if (ev.type === "result") {
            const ai: AiResult = { build: ev.build, model: ev.model, notes: ev.notes, steps: ev.steps };
            const untouched = !draftRef.current || buildRef.current === draftRef.current;
            if (ev.source === "rules") setSource({ kind: "rules" });
            else if (untouched) applyAi(ai, !!draftRef.current);
            else setAiReady(ai);
            if (!draftRef.current && ev.source === "rules") { setHistory([]); setBuild(ev.build); setGen((g) => g + 1); }
          }
        }
      }
      setPhase("done");
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        setLog((l) => [...l, { kind: "status", text: buildRef.current ? "Lost the connection to the AI planner; keeping the draft." : "Lost the connection to the planner. Try again." }]);
        setPhase(buildRef.current ? "done" : "idle");
      }
    }
  }

  /** Swap in the AI's build. The draft (or the user's edits) stays one Undo away. */
  function applyAi(ai: AiResult, overDraft: boolean) {
    if (overDraft) commit(ai.build); else { setHistory([]); setBuild(ai.build); }
    setGen((g) => g + 1);
    setSource({ kind: "ai", model: ai.model }); setNotes(ai.notes ?? null); setAiReady(null);
    setLog((l) => [...l, ...ai.steps.map((s) => ({ kind: "tool" as const, text: `Fixed: ${s.fix}` })), ...(overDraft ? [{ kind: "status" as const, text: `${ai.model ?? "The AI"} revised the draft. Undo brings the draft back.` }] : [])]);
  }

  const onFix = (fix: Fix) => build && commit(applyFix(build, fix));
  const onFixAll = () => build && commit(autoFix(build).build);
  const onFocus = (key: string) => {
    setFocus(key);
    document.getElementById(`row-${key}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    setTimeout(() => setFocus((f) => (f === key ? null : f)), 1600);
  };
  const patch = (key: string, p: Partial<Build["items"][number]>) => build && commit({ ...build, items: build.items.map((i) => (i.key === key ? { ...i, ...p } : i)) });
  const remove = (key: string) => build && commit({ ...build, items: build.items.filter((i) => i.key !== key).map((i) => ({ ...i, power: i.power === key ? undefined : i.power, via: i.via === key ? undefined : i.via })) });
  const pick = (partId: string) => {
    if (!build || !drawer) return;
    if (drawer.mode === "swap") commit(applyFix(build, { kind: "swap", key: drawer.key, partId, label: "" }));
    else commit(addPart(build, partId));
    setDrawer(null);
  };

  const copy = async (what: "bom" | "link") => {
    if (!build) return;
    const content = what === "link" ? location.href : [`Ref,Qty,Part,Manufacturer,MPN,Unit USD,Unit ${fx.currency}`, ...build.items.map((i) => { const p = getPart(i.partId)!; const usd = quotes[i.partId]?.unitPrice ?? p.price; return `${refs[i.key]},${i.qty},"${p.name}",${p.manufacturer},${p.mpn},${usd.toFixed(2)},${(usd * fx.rate).toFixed(2)}`; })].join("\n");
    await navigator.clipboard.writeText(content);
    setCopied(what); setTimeout(() => setCopied(null), 1400);
  };

  const liveTotal = build ? build.items.reduce((a, i) => a + (quotes[i.partId]?.unitPrice ?? getPart(i.partId)?.price ?? 0) * i.qty, 0) : 0;
  const hasLive = build?.items.some((i) => quotes[i.partId]);

  return (
    <div className="board-grid min-h-dvh">
      <header className="mx-auto flex max-w-[88rem] items-center justify-between px-5 py-5 md:px-8">
        <button onClick={() => { setBuild(null); setPhase("idle"); setLog([]); setHistory([]); window.history.replaceState(null, "", "/"); }} className="flex items-center gap-2.5">
          <Logo />
          <span className="font-display text-lg font-bold tracking-[0.08em]">PARTSMITH</span>
        </button>
        <span className="silk-label hidden sm:block">{CATALOG.length} parts · datasheet-checked</span>
      </header>

      <main className="mx-auto max-w-[88rem] px-5 pb-24 md:px-8">
        <AnimatePresence mode="wait">
          {phase === "idle" && !build ? (
            <motion.section key="hero" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, y: -12 }} className="mx-auto max-w-3xl pt-[9vh]">
              <p className="silk-label">Parts lists that wire up</p>
              <h1 className="mt-4 font-display text-[clamp(2.4rem,6vw,4.3rem)] font-semibold leading-[0.98] tracking-[-0.01em]">
                Tell it what you’re building.
                <span className="block text-silk-dim">It picks parts that agree on voltage.</span>
              </h1>
              <p className="mt-6 max-w-xl text-[1.05rem] leading-relaxed text-silk-dim">
                Name a board, a part you already have, or the voltage you’re stuck with. Every rail, logic level, current budget and I²C address is checked before you order.
              </p>
              <Prompt value={text} onChange={setText} onSubmit={run} busy={false} large />
              <div className="mt-6">
                <p className="silk-label mb-3">Try one</p>
                <div className="flex flex-wrap gap-2">
                  {EXAMPLES.map((e) => (
                    <button key={e} onClick={() => run(e)} className="rounded-md border border-mask-line bg-mask-raised/50 px-3 py-1.5 text-left text-sm text-silk-dim transition-colors hover:border-gold hover:text-silk">{e}</button>
                  ))}
                </div>
              </div>
            </motion.section>
          ) : (
            <motion.div key="bench" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
              <Prompt value={text} onChange={setText} onSubmit={run} busy={phase === "planning"} />
              <SerialLog log={log} busy={phase === "planning" || phase === "refining"} source={source} />
              {aiReady && (
                <div role="status" className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-md border border-gold/50 bg-gold/10 px-4 py-2.5 text-sm">
                  <span className="text-silk">{aiReady.model ?? "The AI planner"} finished its version of this build. You’ve edited the draft, so it wasn’t applied.</span>
                  <span className="flex gap-2">
                    <ToolButton onClick={() => applyAi(aiReady, true)}>Show AI build</ToolButton>
                    <ToolButton onClick={() => setAiReady(null)}>Keep mine</ToolButton>
                  </span>
                </div>
              )}

              {phase === "planning" && !build && <PlanningSkeleton />}

              {build && analysis && (
                <div className={`mt-8 transition-opacity ${phase === "planning" ? "pointer-events-none opacity-40" : ""}`}>
                  <div className="flex flex-wrap items-end justify-between gap-4">
                    <div>
                      <p className="silk-label">Build</p>
                      <h2 className="mt-1 font-display text-3xl font-semibold leading-tight md:text-4xl">{build.title}</h2>
                      {(notes || build.summary) && <p className="mt-2 max-w-3xl text-[0.95rem] leading-relaxed text-silk-dim">{notes ?? build.summary}</p>}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <ToolButton onClick={() => setDrawer({ mode: "add" })}>Add part</ToolButton>
                      <ToolButton onClick={undo} disabled={!history.length}>Undo</ToolButton>
                      <ToolButton onClick={() => copy("bom")}>{copied === "bom" ? "Copied" : "Copy BOM"}</ToolButton>
                      <ToolButton onClick={() => copy("link")}>{copied === "link" ? "Copied" : "Copy link"}</ToolButton>
                    </div>
                  </div>

                  <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_23rem]">
                    <div className="min-w-0 space-y-6">
                      <BuildSheet key={gen} build={build} analysis={analysis} refs={refs} quotes={quotes} focus={focus}
                        onSwap={(key) => setDrawer({ mode: "swap", key })} onQty={(key, qty) => patch(key, { qty })} onRemove={remove}
                        onPower={(key, power, rail) => patch(key, { power, rail })} />
                      <section aria-label="Power tree" className="rounded-lg border border-mask-line bg-mask-deep/50 p-4">
                        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                          <p className="silk-label">Power tree</p>
                          <p className="text-xs text-silk-faint">Trace width follows current. Red traces are overloaded.</p>
                          <p className="w-full text-xs text-silk-faint sm:hidden">Swipe sideways to follow the whole tree.</p>
                        </div>
                        <PowerTree build={build} analysis={analysis} refs={refs} onSelect={onFocus} />
                      </section>
                    </div>
                    <aside className="order-first space-y-4 lg:order-none lg:sticky lg:top-6 lg:self-start">
                      <IssuesPanel analysis={analysis} refs={refs} onFix={onFix} onFixAll={onFixAll} onFocus={onFocus} />
                      <Readouts total={liveTotal} live={!!hasLive} analysis={analysis} count={build.items.reduce((a, i) => a + i.qty, 0)} />
                      {analysis.i2cMap.length > 0 && (
                        <section aria-label="I²C bus" className="rounded-lg border border-mask-line p-4">
                          <p className="silk-label mb-2">I²C bus</p>
                          <ul className="space-y-1 font-mono text-xs">
                            {analysis.i2cMap.map((m, i) => (
                              <li key={i} className="flex justify-between gap-3">
                                <span className="text-silk-dim"><span className="text-gold">{refs[m.item]}</span> {m.device}</span>
                                <span className={m.address == null ? "text-fault" : "text-silk"}>{m.address == null ? "no free address" : hex(m.address)}</span>
                              </li>
                            ))}
                          </ul>
                        </section>
                      )}
                    </aside>
                  </div>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      {build && <PartDrawer state={drawer} build={build} onClose={() => setDrawer(null)} onPick={pick} buyLinks={buyLinks} />}
    </div>
  );
}

function Prompt({ value, onChange, onSubmit, busy, large }: { value: string; onChange: (v: string) => void; onSubmit: (v: string) => void; busy: boolean; large?: boolean }) {
  return (
    <form onSubmit={(e) => { e.preventDefault(); onSubmit(value); }} className={`relative ${large ? "mt-9" : ""}`}>
      <label htmlFor="prompt" className="sr-only">Describe your project</label>
      <textarea
        id="prompt" value={value} onChange={(e) => onChange(e.target.value)} rows={large ? 3 : 1}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSubmit(value); } }}
        placeholder="e.g. ESP32 plant waterer with a soil sensor and a 5V pump, runs off a 12V adapter"
        className={`block max-h-48 w-full resize-none rounded-lg [field-sizing:content] border border-mask-line bg-mask-deep/80 pr-36 text-silk placeholder:text-silk-faint focus:border-gold focus:outline-none ${large ? "px-5 py-4 text-lg leading-relaxed" : "px-4 py-3 text-[0.95rem]"}`}
      />
      <button type="submit" disabled={busy || value.trim().length < 3}
        className="absolute bottom-2.5 right-2.5 rounded-md bg-gold px-4 py-2 font-display text-sm font-semibold tracking-wide text-mask-deep transition-colors hover:bg-gold-bright disabled:cursor-not-allowed disabled:opacity-40">
        {busy ? "Planning…" : "Plan parts"}
      </button>
    </form>
  );
}

function SerialLog({ log, busy, source }: { log: LogLine[]; busy: boolean; source: { kind: "ai" | "rules"; model?: string } | null }) {
  if (!log.length && !busy) return null;
  return (
    <div className="mt-3 rounded-md border border-mask-line/70 bg-mask-deep/70 px-4 py-2.5 font-mono text-xs leading-relaxed" aria-live="polite">
      {log.slice(-6).map((l, i) => (
        <p key={i} className={l.kind === "status" ? "text-silk-dim" : "text-silk-faint"}><span className="text-gold">›</span> {l.text}</p>
      ))}
      {busy && <p className="text-silk-faint"><span className="text-gold">›</span> <span className="caret">▍</span></p>}
      {!busy && source && <p className="mt-1 text-silk-faint">Planned by {source.kind === "ai" ? `${source.model ?? "the AI planner"} + compatibility engine` : "the rules engine"}.</p>}
    </div>
  );
}

function Readouts({ total, live, analysis, count }: { total: number; live: boolean; analysis: NonNullable<ReturnType<typeof analyze>>; count: number }) {
  const { money, currency, setCurrency, rate, updated } = useCurrency();
  const cells = [
    { label: live ? "Total (live)" : "Total (est.)", value: money(total) },
    { label: "Parts", value: String(count) },
    { label: "GPIO", value: analysis.pins.available != null ? `${analysis.pins.used}/${analysis.pins.available}` : "—" },
    { label: "Battery life", value: analysis.batteryHours != null ? (analysis.batteryHours >= 48 ? `${Math.round(analysis.batteryHours / 24)} days` : `${analysis.batteryHours} h`) : "—" },
  ];
  const peak = analysis.rails.reduce((a, r) => Math.max(a, r.loadMaxmA), 0);
  return (
    <section aria-label="Totals" className="grid grid-cols-2 overflow-hidden rounded-lg border border-mask-line">
      {cells.map((c, i) => (
        <div key={c.label} className={`px-4 py-3 ${i % 2 ? "border-l border-mask-line" : ""} ${i > 1 ? "border-t border-mask-line" : ""}`}>
          <p className="silk-label">{c.label}</p>
          <p className="mt-1 font-mono text-xl text-silk">{c.value}</p>
        </div>
      ))}
      <div className="col-span-2 flex flex-wrap items-center justify-between gap-2 border-t border-mask-line px-4 py-2.5 font-mono text-[0.7rem] text-silk-faint">
        <span>Highest rail peak {fmtmA(peak)}{analysis.batteryHours != null ? " · life at typical draw" : ""}</span>
        <label className="flex items-center gap-1.5">
          <span>Prices in</span>
          <select value={currency} onChange={(e) => setCurrency(e.target.value)} aria-label="Currency"
            className="rounded border border-mask-line bg-mask-deep px-1 py-0.5 text-silk-dim hover:border-silk-faint focus:border-gold focus:outline-none">
            {[...new Set([currency, ...COMMON_CURRENCIES])].map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
      </div>
      {currency !== "USD" && (
        <p className="col-span-2 border-t border-mask-line px-4 py-2 font-mono text-[0.65rem] leading-relaxed text-silk-faint">
          Converted from USD at 1 USD = {rate.toLocaleString(undefined, { maximumFractionDigits: 2 })} {currency}{updated ? ` (${new Date(updated).toLocaleDateString()})` : ""}. Distributors bill in USD; import duty and shipping not included.
        </p>
      )}
    </section>
  );
}

function ToolButton({ children, onClick, disabled }: { children: React.ReactNode; onClick: () => void; disabled?: boolean }) {
  return (
    <button onClick={onClick} disabled={disabled} className="rounded-md border border-mask-line px-3 py-1.5 text-sm text-silk-dim transition-colors hover:border-silk-faint hover:text-silk disabled:cursor-not-allowed disabled:opacity-35">
      {children}
    </button>
  );
}

function PlanningSkeleton() {
  return (
    <div className="mt-8 space-y-2" aria-hidden>
      {[0, 1, 2, 3, 4].map((i) => <div key={i} className="h-14 animate-pulse rounded-md bg-mask-raised/50" style={{ animationDelay: `${i * 90}ms` }} />)}
    </div>
  );
}

function Logo() {
  return (
    <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden>
      <rect x="5" y="5" width="16" height="16" rx="2" fill="none" stroke="var(--color-silk)" strokeWidth="1.5" />
      {[8.5, 13, 17.5].map((p) => (
        <g key={p} fill="var(--color-gold)">
          <rect x={p - 1} y="1" width="2" height="4" rx=".5" /><rect x={p - 1} y="21" width="2" height="4" rx=".5" />
          <rect x="1" y={p - 1} width="4" height="2" rx=".5" /><rect x="21" y={p - 1} width="4" height="2" rx=".5" />
        </g>
      ))}
      <circle cx="9" cy="9" r="1.3" fill="var(--color-silk)" />
    </svg>
  );
}
