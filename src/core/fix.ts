import { analyze } from "./analyze";
import { getPart } from "./catalog";
import type { Analysis, Build, BuildItem, Fix } from "./types";

export function uniqueKey(build: Build, base: string): string {
  const keys = new Set(build.items.map((i) => i.key));
  if (!keys.has(base)) return base;
  for (let n = 2; ; n++) if (!keys.has(`${base}-${n}`)) return `${base}-${n}`;
}

const clean = (i: BuildItem): BuildItem => Object.fromEntries(Object.entries(i).filter(([, v]) => v !== undefined)) as BuildItem;

/** Apply one fix and return a new build. "$new" in rewires refers to the added item. */
export function applyFix(build: Build, fix: Fix): Build {
  const items = build.items.map((i) => ({ ...i }));
  const next: Build = { ...build, items };
  if (fix.kind === "swap") {
    const it = items.find((i) => i.key === fix.key);
    if (it) {
      it.partId = fix.partId;
      // Fixed-output replacements don't need a set voltage.
      const p = getPart(fix.partId);
      if (p?.regulator && typeof p.regulator.vout === "number") delete it.setV;
    }
  } else if (fix.kind === "patch") {
    const idx = items.findIndex((i) => i.key === fix.key);
    if (idx >= 0) items[idx] = clean({ ...items[idx], ...fix.patch });
  } else {
    const key = fix.item.key ?? uniqueKey(next, fix.item.partId);
    items.push(clean({ ...fix.item, key } as BuildItem));
    for (const r of fix.rewire ?? []) {
      const idx = items.findIndex((i) => i.key === r.key);
      if (idx < 0) continue;
      const patch = Object.fromEntries(Object.entries(r.patch).map(([k, v]) => [k, v === "$new" ? key : v]));
      items[idx] = clean({ ...items[idx], ...patch });
    }
  }
  return next;
}

export interface FixStep {
  issue: string;
  fix: string;
}

/** Repeatedly apply the engine's own fixes until no fixable error/warning remains. */
export function autoFix(build: Build, opts: { maxSteps?: number; warnings?: boolean } = {}): { build: Build; analysis: Analysis; steps: FixStep[] } {
  const maxSteps = opts.maxSteps ?? 12;
  const steps: FixStep[] = [];
  const tried = new Set<string>();
  let current = build;
  let analysis = analyze(current);
  for (let n = 0; n < maxSteps; n++) {
    const candidate = analysis.issues.find(
      (i) => i.fix && !tried.has(`${i.id}|${i.fix.label}`) && (i.severity === "error" || (opts.warnings !== false && i.severity === "warning")),
    );
    if (!candidate) break;
    tried.add(`${candidate.id}|${candidate.fix!.label}`);
    const proposed = applyFix(current, candidate.fix!);
    const after = analyze(proposed);
    const errs = (a: Analysis) => a.issues.filter((i) => i.severity === "error").length;
    // Only keep fixes that don't make things worse.
    if (errs(after) <= errs(analysis)) {
      current = proposed;
      analysis = after;
      steps.push({ issue: candidate.title, fix: candidate.fix!.label });
    }
  }
  return { build: current, analysis, steps };
}
