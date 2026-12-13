"use client";

import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { addPart, alternativesFor, analyze, getPart, searchParts, type Build, type Category, type Part } from "@/core";
import { useCurrency } from "./currency";
import { fmtmA } from "./model";


export type DrawerMode = { mode: "swap"; key: string } | { mode: "add" } | null;

const CATS: Array<{ id: Category | "all"; label: string }> = [
  { id: "all", label: "All" }, { id: "sensor", label: "Sensors" }, { id: "display", label: "Displays" }, { id: "comms", label: "Radios" },
  { id: "actuator", label: "Motors" }, { id: "motor-driver", label: "Drivers" }, { id: "regulator", label: "Regulators" },
  { id: "battery", label: "Batteries" }, { id: "mcu", label: "Boards" }, { id: "storage", label: "Storage" }, { id: "input", label: "Input" },
];

function specLine(p: Part) {
  const bits: string[] = [];
  if (p.supply.length) bits.push(p.supply.map((s) => `${s.min}–${s.max} V`).join(" / "));
  if (typeof p.logic === "number") bits.push(`${p.logic} V logic`);
  if (p.current.max) bits.push(`${fmtmA(p.current.typ)} typ`);
  if (p.interfaces.length) bits.push(p.interfaces.slice(0, 3).map((i) => i.toUpperCase().replace("I2C", "I²C")).join(" "));
  if (p.battery) bits.push(`${p.battery.capacitymAh} mAh`);
  if (p.regulator) bits.push(`${p.regulator.maxmA} mA out`);
  return bits.join(" · ");
}

function Fit({ errors, warnings }: { errors: number; warnings: number }) {
  if (errors) return <span className="silk-label !text-fault">{errors} conflict{errors > 1 ? "s" : ""}</span>;
  if (warnings) return <span className="silk-label !text-caution">Fits · {warnings} note{warnings > 1 ? "s" : ""}</span>;
  return <span className="silk-label !text-led">Fits</span>;
}

export function PartDrawer({ state, build, onClose, onPick, buyLinks }: {
  state: DrawerMode;
  build: Build;
  onClose: () => void;
  onPick: (partId: string) => void;
  buyLinks: (p: Part) => Record<string, string>;
}) {
  const { money } = useCurrency();
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<Category | "all">("all");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { setQ(""); setCat("all"); if (state?.mode === "add") setTimeout(() => inputRef.current?.focus(), 60); }, [state]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const current = state?.mode === "swap" ? getPart(build.items.find((i) => i.key === state.key)?.partId ?? "") : undefined;
  const mcu = build.items.map((i) => getPart(i.partId)).find((p) => p?.mcu);

  const rows = useMemo(() => {
    if (!state) return [];
    if (state.mode === "swap") return alternativesFor(build, state.key, 20).map((a) => ({ part: a.part, errors: a.errors, warnings: a.warnings, delta: a.priceDelta }));
    const before = analyze(build).issues.filter((i) => i.severity === "error").length;
    return searchParts({ text: q || undefined, category: cat === "all" ? undefined : cat, logicV: mcu?.mcu?.logicV, limit: 30 })
      .map((h) => {
        const a = analyze(addPart(build, h.part.id));
        const newErr = Math.max(0, a.issues.filter((i) => i.severity === "error").length - before);
        return { part: h.part, errors: newErr, warnings: 0, delta: h.part.price };
      })
      .sort((a, b) => a.errors - b.errors);
  }, [state, build, q, cat, mcu]);

  return (
    <AnimatePresence>
      {state && (
        <>
          <motion.div className="fixed inset-0 z-40 bg-mask-deep/70 backdrop-blur-[2px]" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose} />
          <motion.aside
            role="dialog" aria-modal="true" aria-label={state.mode === "swap" ? "Swap part" : "Add a part"}
            className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[34rem] flex-col border-l border-mask-line bg-mask shadow-2xl"
            initial={{ x: "100%" }} animate={{ x: 0 }} exit={{ x: "100%" }} transition={{ type: "spring", damping: 32, stiffness: 320 }}
          >
            <header className="border-b border-mask-line px-6 pb-4 pt-5">
              <div className="flex items-center justify-between">
                <p className="silk-label">{state.mode === "swap" ? "Swap part" : "Add a part"}</p>
                <button onClick={onClose} className="rounded px-2 py-1 font-mono text-xs text-silk-dim hover:text-silk">Close · Esc</button>
              </div>
              {current && (
                <div className="mt-3">
                  <h2 className="font-display text-xl font-semibold leading-tight">{current.name}</h2>
                  <p className="mt-1 font-mono text-xs text-silk-dim">{current.manufacturer} · {current.mpn}</p>
                  <p className="mt-2 text-sm text-silk-dim">{current.description}</p>
                  {current.notes?.map((n) => <p key={n} className="mt-2 border-l-2 border-gold pl-3 text-sm text-silk">{n}</p>)}
                  <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-xs">
                    {Object.entries(current.specs).map(([k, v]) => (
                      <div key={k} className="flex justify-between gap-2 border-b border-mask-line/60 py-1"><dt className="text-silk-faint">{k}</dt><dd className="text-right text-silk">{v}</dd></div>
                    ))}
                  </dl>
                  <div className="mt-3 flex flex-wrap gap-3 font-mono text-xs">
                    {current.datasheet && <a className="text-gold underline-offset-4 hover:underline" href={current.datasheet} target="_blank" rel="noreferrer">Datasheet ↗</a>}
                    {Object.entries(buyLinks(current)).map(([k, v]) => <a key={k} className="text-silk-dim underline-offset-4 hover:text-silk hover:underline" href={v} target="_blank" rel="noreferrer">{k} ↗</a>)}
                  </div>
                  <p className="silk-label mt-5">Alternatives, checked against this build</p>
                </div>
              )}
              {state.mode === "add" && (
                <>
                  <input
                    ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search: “co2”, “servo”, “BME280”, “3.3V regulator”"
                    className="mt-3 w-full rounded-md border border-mask-line bg-mask-deep px-3 py-2.5 font-mono text-sm text-silk placeholder:text-silk-faint focus:border-gold focus:outline-none"
                  />
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {CATS.map((c) => (
                      <button key={c.id} onClick={() => setCat(c.id)} aria-pressed={cat === c.id}
                        className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${cat === c.id ? "border-gold bg-gold text-mask-deep" : "border-mask-line text-silk-dim hover:border-silk-faint hover:text-silk"}`}>
                        {c.label}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </header>
            <ul className="flex-1 divide-y divide-mask-line/70 overflow-y-auto">
              {rows.length === 0 && <li className="px-6 py-10 text-sm text-silk-dim">No parts match. Try a broader word, like “temperature” or “motor”.</li>}
              {rows.map((r) => (
                <li key={r.part.id}>
                  <button onClick={() => onPick(r.part.id)} className="group grid w-full grid-cols-[1fr_auto] gap-x-4 px-6 py-3.5 text-left transition-colors hover:bg-mask-raised">
                    <span>
                      <span className="block text-[0.95rem] font-medium text-silk group-hover:text-gold-bright">{r.part.name}</span>
                      <span className="mt-0.5 block font-mono text-[0.7rem] text-silk-faint">{r.part.manufacturer} · {r.part.mpn}</span>
                      <span className="mt-1 block font-mono text-xs text-silk-dim">{specLine(r.part)}</span>
                    </span>
                    <span className="flex flex-col items-end justify-between gap-1">
                      <span className="font-mono text-sm text-silk">
                        {state.mode === "swap" ? (r.delta === 0 ? "same price" : `${r.delta > 0 ? "+" : "−"}${money(Math.abs(r.delta))}`) : money(r.part.price)}
                      </span>
                      <Fit errors={r.errors} warnings={r.warnings} />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}
