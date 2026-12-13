"use client";

import { AnimatePresence, motion } from "motion/react";
import type { Analysis, Fix, Issue } from "@/core";

const TONE = {
  error: { dot: "bg-fault", text: "text-fault", label: "Conflict" },
  warning: { dot: "bg-caution", text: "text-caution", label: "Check" },
  info: { dot: "bg-silk-faint", text: "text-silk-dim", label: "Note" },
} as const;

export function StatusLed({ analysis }: { analysis: Analysis }) {
  const e = analysis.issues.filter((i) => i.severity === "error").length;
  const w = analysis.issues.filter((i) => i.severity === "warning").length;
  const color = e ? "bg-fault shadow-[0_0_14px_var(--color-fault)]" : w ? "bg-caution shadow-[0_0_14px_var(--color-caution)]" : "bg-led shadow-[0_0_14px_var(--color-led)]";
  const text = e ? `${e} conflict${e > 1 ? "s" : ""} to fix` : w ? `Compatible · ${w} thing${w > 1 ? "s" : ""} to check` : "Compatible";
  return (
    <div className="flex items-center gap-3" role="status" aria-live="polite">
      <span className={`size-3 shrink-0 rounded-full ${color}`} />
      <span className="font-display text-lg font-semibold tracking-wide">{text}</span>
    </div>
  );
}

export function IssuesPanel({ analysis, refs, onFix, onFixAll, onFocus }: {
  analysis: Analysis;
  refs: Record<string, string>;
  onFix: (fix: Fix) => void;
  onFixAll: () => void;
  onFocus: (key: string) => void;
}) {
  const fixable = analysis.issues.filter((i) => i.fix && i.severity !== "info").length;
  return (
    <section aria-label="Compatibility" className="rounded-lg border border-mask-line bg-mask-raised/60">
      <div className="flex items-center justify-between gap-3 border-b border-mask-line px-4 py-3.5">
        <StatusLed analysis={analysis} />
        {fixable > 1 && (
          <button onClick={onFixAll} className="shrink-0 rounded-md border border-gold px-2.5 py-1 text-xs font-medium text-gold transition-colors hover:bg-gold hover:text-mask-deep">
            Fix all ({fixable})
          </button>
        )}
      </div>
      {analysis.issues.length === 0 ? (
        <p className="px-4 py-4 text-sm text-silk-dim">Every rail, logic level, I²C address and driver checks out.</p>
      ) : (
        <ul className="divide-y divide-mask-line/70">
          <AnimatePresence initial={false}>
            {analysis.issues.map((i) => <IssueRow key={i.id} issue={i} refs={refs} onFix={onFix} onFocus={onFocus} />)}
          </AnimatePresence>
        </ul>
      )}
    </section>
  );
}

function IssueRow({ issue, refs, onFix, onFocus }: { issue: Issue; refs: Record<string, string>; onFix: (f: Fix) => void; onFocus: (k: string) => void }) {
  const t = TONE[issue.severity];
  return (
    <motion.li layout initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.18 }} className="overflow-hidden">
      <div className="px-4 py-3">
        <div className="flex items-start gap-2.5">
          <span className={`mt-1.5 size-1.5 shrink-0 rounded-full ${t.dot}`} />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium leading-snug text-silk">{issue.title}</p>
            <p className="mt-1 text-[0.8rem] leading-relaxed text-silk-dim">{issue.detail}</p>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <span className={`silk-label ${t.text}`}>{t.label}</span>
              {issue.items.filter((k) => refs[k]).map((k) => (
                <button key={k} onClick={() => onFocus(k)} className="font-mono text-[0.7rem] text-gold underline-offset-4 hover:underline">{refs[k]}</button>
              ))}
              {issue.fix && (
                <button onClick={() => onFix(issue.fix!)} className="ml-auto rounded bg-gold/15 px-2 py-0.5 text-xs font-medium text-gold-bright transition-colors hover:bg-gold hover:text-mask-deep">
                  {issue.fix.label}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </motion.li>
  );
}
