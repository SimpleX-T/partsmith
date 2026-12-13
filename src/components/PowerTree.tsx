"use client";

import { getPart, type Analysis, type Build } from "@/core";
import { fmtmA, fmtV } from "./model";

const W = 164, H = 46, COL = 250, ROW = 58, PAD = 16;
const USB = "__usb";

interface Node { key: string; label: string; sub: string; ref: string; depth: number; y: number; source: boolean }
interface Edge { from: string; to: string; mA: number; peak: number; state: "ok" | "tight" | "over" }

/**
 * The build's power distribution drawn like copper on a board:
 * trace width follows the current it carries; overloaded rails turn red.
 */
export function PowerTree({ build, analysis, refs, onSelect }: { build: Build; analysis: Analysis; refs: Record<string, string>; onSelect?: (key: string) => void }) {
  const items = build.items.filter((i) => getPart(i.partId));
  const part = (k: string) => getPart(items.find((i) => i.key === k)!.partId)!;
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  const mcuUnpowered = items.find((i) => part(i.key).category === "mcu" && !i.power);
  if (mcuUnpowered) roots.push(USB);
  for (const it of items) {
    const p = part(it.key);
    const isSource = p.category === "battery" || p.category === "power-source";
    if (it.power && items.some((x) => x.key === it.power)) children.set(it.power, [...(children.get(it.power) ?? []), it.key]);
    else if (it === mcuUnpowered) children.set(USB, [it.key]);
    else if (isSource) roots.push(it.key);
  }

  const nodes = new Map<string, Node>();
  let row = 0;
  const place = (key: string, depth: number, seen: Set<string>): number => {
    if (seen.has(key)) return 0;
    seen.add(key);
    const kids = children.get(key) ?? [];
    let y: number;
    if (kids.length === 0) y = row++ * ROW;
    else {
      const ys = kids.map((k) => place(k, depth + 1, seen));
      y = (Math.min(...ys) + Math.max(...ys)) / 2;
    }
    if (key === USB) nodes.set(key, { key, label: "USB port", sub: "5 V · 500 mA", ref: "J0", depth, y, source: true });
    else {
      const p = part(key);
      const it = items.find((i) => i.key === key)!;
      const src = p.category === "battery" || p.category === "power-source";
      const v = analysis.supplyOf[key];
      nodes.set(key, {
        key, ref: refs[key] ?? "", depth, y, source: src,
        label: `${it.qty > 1 ? `${it.qty}× ` : ""}${p.name.replace(/\s*\(.*\)$/, "")}`,
        sub: src ? fmtV(v) : `${fmtV(v)} in · ${fmtmA(analysis.drawOf[key]?.typ ?? 0)}`,
      });
    }
    return y;
  };
  const seen = new Set<string>();
  for (const r of roots) place(r, 0, seen);
  if (nodes.size === 0) return null;

  const railState = (prov: string, child: string): Edge["state"] => {
    const r = analysis.rails.find((x) => x.provider === prov && x.consumers.includes(child));
    if (!r || !r.capacitymA) return "ok";
    return r.loadMaxmA > r.capacitymA ? "over" : r.loadMaxmA > r.capacitymA * 0.8 ? "tight" : "ok";
  };
  const edges: Edge[] = [];
  for (const [from, kids] of children) for (const to of kids) {
    if (!nodes.has(from) || !nodes.has(to)) continue;
    const d = analysis.drawOf[to] ?? { typ: 0, max: 0 };
    edges.push({ from, to, mA: d.typ, peak: d.max, state: railState(from, to) });
  }
  const maxmA = Math.max(1, ...edges.map((e) => e.peak));
  const width = (mA: number) => 1.5 + 7 * Math.sqrt(mA / maxmA);

  const depthMax = Math.max(...[...nodes.values()].map((n) => n.depth));
  const svgW = PAD * 2 + depthMax * COL + W;
  const svgH = PAD * 2 + Math.max(...[...nodes.values()].map((n) => n.y)) + H;
  const x = (n: Node) => PAD + n.depth * COL;
  const yc = (n: Node) => PAD + n.y + H / 2;

  // 45° chamfered route, like an autorouted trace.
  const route = (a: Node, b: Node) => {
    const x1 = x(a) + W, y1 = yc(a), x2 = x(b), y2 = yc(b);
    // Bend right after leaving the parent so the long straight run (and its label) sits at the child.
    const mx = x1 + 22;
    const dy = y2 - y1;
    if (Math.abs(dy) < 1) return `M${x1},${y1} H${x2}`;
    const c = Math.min(12, Math.abs(dy) / 2), s = Math.sign(dy);
    return `M${x1},${y1} H${mx - c} L${mx},${y1 + s * c} V${y2 - s * c} L${mx + c},${y2} H${x2}`;
  };
  const color = { ok: "var(--color-gold)", tight: "var(--color-caution)", over: "var(--color-fault)" } as const;

  return (
    <div className="overflow-x-auto">
      <svg width={svgW} height={svgH} viewBox={`0 0 ${svgW} ${svgH}`} role="img" aria-label="Power distribution tree" className="block">
        {edges.map((e) => {
          const a = nodes.get(e.from)!, b = nodes.get(e.to)!;
          const d = route(a, b);
          const w = width(e.peak);
          return (
            <g key={`${e.from}-${e.to}`}>
              <path d={d} fill="none" stroke={color[e.state]} strokeOpacity={0.22} strokeWidth={w + 5} strokeLinejoin="round" />
              <path d={d} fill="none" stroke={color[e.state]} strokeWidth={w} strokeLinejoin="round" />
              <path d={d} fill="none" stroke="#fff6dc" strokeOpacity={0.55} strokeWidth={Math.max(1, w / 3)} className="trace-flow" />
              <text x={x(b) - 8} y={yc(b) - w / 2 - 5} textAnchor="end" className="fill-silk-dim font-mono" fontSize={10}>
                {fmtmA(e.mA)}
                {e.state === "over" && <tspan className="fill-fault"> · over</tspan>}
              </text>
            </g>
          );
        })}
        {[...nodes.values()].map((n) => (
          <g
            key={n.key}
            transform={`translate(${x(n)},${PAD + n.y})`}
            className={onSelect && n.key !== USB ? "cursor-pointer" : undefined}
            onClick={() => n.key !== USB && onSelect?.(n.key)}
          >
            <rect width={W} height={H} rx={6} fill={n.source ? "#2a2412" : "var(--color-mask-raised)"} stroke={n.source ? "var(--color-gold)" : "var(--color-mask-line)"} />
            {/* SMD pads at the trace entry/exit */}
            <rect x={-3} y={H / 2 - 5} width={6} height={10} rx={1} fill="var(--color-gold)" opacity={n.depth === 0 ? 0 : 1} />
            {(children.get(n.key)?.length ?? 0) > 0 && <rect x={W - 3} y={H / 2 - 5} width={6} height={10} rx={1} fill="var(--color-gold)" />}
            <text x={12} y={19} fontSize={12} className="fill-silk" style={{ fontFamily: "var(--font-sans)", fontWeight: 500 }}>
              <tspan className="fill-gold font-mono" fontSize={10}>{n.ref} </tspan>
              {n.label.length > 19 ? n.label.slice(0, 18).trimEnd() + "…" : n.label}
            </text>
            <text x={12} y={35} fontSize={10.5} className="fill-silk-dim font-mono">{n.sub}</text>
          </g>
        ))}
      </svg>
    </div>
  );
}
