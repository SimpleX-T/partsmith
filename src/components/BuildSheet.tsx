"use client";

import { motion } from "motion/react";
import { getPart, type Analysis, type Build, type BuildItem, type Part } from "@/core";
import { useCurrency } from "./currency";
import { fmtmA, fmtV, GROUPS, groupOf } from "./model";

export interface LiveQuote { unitPrice: number; url: string; source: string; stock: number | null }

function railOptions(build: Build, item: BuildItem, p: Part) {
  const opts: Array<{ value: string; label: string }> = [];
  for (const other of build.items) {
    if (other.key === item.key) continue;
    const op = getPart(other.partId);
    if (!op) continue;
    if (op.driver && p.motor) opts.push({ value: `${other.key}|`, label: `${op.name.split(" (")[0]} outputs` });
    else if (!op.driver) for (const r of op.rails ?? []) opts.push({ value: `${other.key}|${r.v}`, label: `${op.name.split(" (")[0]} · ${r.label}` });
  }
  return opts;
}

export function BuildSheet({ build, analysis, refs, quotes, focus, onSwap, onQty, onRemove, onPower }: {
  build: Build;
  analysis: Analysis;
  refs: Record<string, string>;
  quotes: Record<string, LiveQuote>;
  focus: string | null;
  onSwap: (key: string) => void;
  onQty: (key: string, qty: number) => void;
  onRemove: (key: string) => void;
  onPower: (key: string, power: string | undefined, rail: number | "in" | undefined) => void;
}) {
  const { money } = useCurrency();
  const sev = (key: string) => {
    const hits = analysis.issues.filter((i) => i.items[0] === key || (i.items.includes(key) && i.code !== "OVERCURRENT"));
    return hits.some((i) => i.severity === "error") ? "error" : hits.some((i) => i.severity === "warning") ? "warning" : null;
  };

  return (
    <div className="overflow-hidden rounded-lg border border-mask-line">
      <div className="hidden grid-cols-[3.5rem_1fr_7rem_6rem_6.5rem_5.5rem_4.5rem] gap-3 border-b border-mask-line bg-mask-deep/60 px-4 py-2.5 md:grid">
        {["Ref", "Part", "Supply", "Draw", "Qty", "Price", ""].map((h) => <span key={h} className="silk-label">{h}</span>)}
      </div>
      {GROUPS.map((g) => {
        const rows = build.items.filter((i) => { const p = getPart(i.partId); return p && groupOf(p) === g.id; });
        if (!rows.length) return null;
        return (
          <section key={g.id} aria-label={g.label}>
            {/* Animates with the rows so a heading never sits on a row mid-reflow. */}
            <motion.div layout="position" className="flex items-baseline gap-3 border-b border-mask-line/70 bg-mask-raised/40 px-4 py-2">
              <h3 className="font-display text-sm font-semibold uppercase tracking-[0.12em] text-silk">{g.label}</h3>
              <span className="text-xs text-silk-faint">{g.hint}</span>
            </motion.div>
            {rows.map((it) => {
              const p = getPart(it.partId)!;
              const s = sev(it.key);
              const q = quotes[it.partId];
              const price = (q?.unitPrice ?? p.price) * it.qty;
              const opts = railOptions(build, it, p);
              // Exact rail if it matches an option, else any option from the same provider.
              const current = !it.power ? "" : (opts.find((o) => o.value === `${it.power}|${it.rail ?? ""}`) ?? opts.find((o) => o.value.startsWith(`${it.power}|`)))?.value ?? "";
              const draw = analysis.drawOf[it.key];
              const isSource = p.category === "battery" || p.category === "power-source";
              return (
                <motion.div
                  key={it.key} id={`row-${it.key}`} layout="position"
                  className={`relative grid grid-cols-[3rem_1fr_auto] gap-x-3 gap-y-2 border-b border-mask-line/50 px-4 py-3.5 transition-colors last:border-b-0 md:grid-cols-[3.5rem_1fr_7rem_6rem_6.5rem_5.5rem_4.5rem] md:items-center ${focus === it.key ? "bg-gold/10" : "hover:bg-mask-raised/40"}`}
                >
                  {s && <span aria-hidden className={`absolute inset-y-2 left-0 w-[3px] rounded-r ${s === "error" ? "bg-fault" : "bg-caution"}`} />}
                  <span className="font-mono text-sm text-gold">{refs[it.key]}</span>
                  <div className="min-w-0">
                    <button onClick={() => onSwap(it.key)} className="text-left text-[0.95rem] font-medium leading-snug text-silk underline-offset-4 hover:text-gold-bright hover:underline">{p.name}</button>
                    <p className="mt-0.5 font-mono text-[0.7rem] text-silk-faint">{p.manufacturer} · {p.mpn} · {it.role}</p>
                    {it.why && <p className="mt-1 text-[0.8rem] text-silk-dim">{it.why}</p>}
                    {!isSource && p.supply.length > 0 && (
                      <label className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-silk-faint">
                        <span>Fed from</span>
                        <select
                          value={current}
                          onChange={(e) => {
                            const [k, r] = e.target.value.split("|");
                            onPower(it.key, k || undefined, r === "" || r == null ? undefined : r === "in" ? "in" : Number(r));
                          }}
                          className="w-full min-w-0 max-w-[16rem] truncate rounded sm:w-auto border border-mask-line bg-mask-deep px-1.5 py-0.5 font-mono text-[0.7rem] text-silk-dim hover:border-silk-faint focus:border-gold focus:outline-none"
                        >
                          <option value="">{p.category === "mcu" ? "USB cable" : "Not connected"}</option>
                          {opts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                      </label>
                    )}
                  </div>
                  <span className="col-start-3 row-start-1 text-right font-mono text-sm md:hidden">{money(price)}</span>
                  <span className="col-span-3 font-mono text-xs text-silk-dim md:col-span-1 md:text-sm">
                    <span className="md:hidden text-silk-faint">Supply </span>{fmtV(analysis.supplyOf[it.key])}
                  </span>
                  <span className="hidden font-mono text-sm text-silk-dim md:block">{isSource ? "—" : fmtmA(draw?.typ ?? 0)}</span>
                  <div className="col-span-2 flex items-center gap-1 md:col-span-1">
                    <button aria-label={`Fewer ${p.name}`} onClick={() => onQty(it.key, Math.max(1, it.qty - 1))} className="size-7 rounded border border-mask-line font-mono text-silk-dim hover:border-silk-faint hover:text-silk">−</button>
                    <span className="w-7 text-center font-mono text-sm">{it.qty}</span>
                    <button aria-label={`More ${p.name}`} onClick={() => onQty(it.key, Math.min(64, it.qty + 1))} className="size-7 rounded border border-mask-line font-mono text-silk-dim hover:border-silk-faint hover:text-silk">+</button>
                  </div>
                  <span className="hidden font-mono text-sm md:block">
                    {money(price)}
                    {q && <a href={q.url} target="_blank" rel="noreferrer" className="block text-[0.65rem] uppercase tracking-wider text-led hover:underline">{q.source} live</a>}
                  </span>
                  <div className="flex justify-end gap-1">
                    <button onClick={() => onSwap(it.key)} className="rounded px-1.5 py-1 text-xs text-silk-dim hover:bg-mask-raised hover:text-gold-bright">Swap</button>
                    <button onClick={() => onRemove(it.key)} aria-label={`Remove ${p.name}`} className="rounded px-1.5 py-1 text-xs text-silk-faint hover:bg-mask-raised hover:text-fault">✕</button>
                  </div>
                </motion.div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
