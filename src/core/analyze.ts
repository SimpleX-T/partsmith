import { CATALOG, getPart } from "./catalog";
import type { Analysis, Build, BuildItem, Fix, Issue, Part, RailReport, RailSpec, Range, Severity } from "./types";

// The compatibility engine. Pure function of (build, catalog) → analysis.
// Every issue carries a concrete, machine-applicable fix when one exists,
// so the planner, the AI agent and the UI's "fix it" button all share one brain.

export const USB = "__usb";
const USB_RANGE: Range = { min: 4.75, max: 5.25 };
const USB_MA = 500;

const fmtV = (r: Range) => (Math.abs(r.max - r.min) < 0.05 ? `${r.max.toFixed(1)} V` : `${r.min.toFixed(1)}–${r.max.toFixed(1)} V`);
const mid = (r: Range) => (r.min + r.max) / 2;

interface Ctx {
  build: Build;
  items: Map<string, BuildItem>;
  part: (key: string) => Part;
  mcu: BuildItem | undefined;
  issues: Issue[];
  supplyMemo: Map<string, Range | null>;
  railMemo: Map<string, { provider: string; rail: RailSpec | null; range: Range | null } | null>;
}

function issue(ctx: Ctx, severity: Severity, code: string, items: string[], title: string, detail: string, fix?: Fix) {
  const id = `${code}:${items.join(",")}`;
  if (ctx.issues.some((i) => i.id === id)) return;
  ctx.issues.push({ id, severity, code, title, detail, items, fix });
}

const isPowerOnly = (p: Part) => ["regulator", "battery", "power-source", "charger"].includes(p.category);

// ─────────────────────────────────────────── power topology

/** Voltage range a rail actually delivers. */
function railRange(ctx: Ctx, providerKey: string, rail: RailSpec): Range | null {
  const item = ctx.items.get(providerKey)!;
  const p = ctx.part(providerKey);
  if (typeof rail.v === "number") {
    const reg = p.regulator;
    if (reg && reg.topology === "ldo" && typeof reg.vout === "number") {
      // Linear regulators sag when the input falls below vout + dropout.
      const vin = supplyRange(ctx, providerKey);
      if (vin) return { min: Math.max(0, Math.min(rail.v, vin.min - (reg.dropout ?? 0))), max: Math.min(rail.v, vin.max) };
    }
    return { min: rail.v, max: rail.v };
  }
  if (p.regulator && typeof p.regulator.vout !== "number") return item.setV != null ? { min: item.setV, max: item.setV } : null;
  if (p.battery && p.sourceV && typeof p.sourceV !== "number") return p.sourceV;
  if (p.sourceV != null) {
    if (typeof p.sourceV === "number") return { min: p.sourceV, max: p.sourceV };
    return item.setV != null ? { min: item.setV, max: item.setV } : null;
  }
  return supplyRange(ctx, providerKey);
}

/** Which provider rail feeds a consumer, and what voltage it sees. */
export function resolveRail(ctx: Ctx, key: string) {
  if (ctx.railMemo.has(key)) return ctx.railMemo.get(key)!;
  ctx.railMemo.set(key, null); // cycle guard
  const item = ctx.items.get(key)!;
  let result: { provider: string; rail: RailSpec | null; range: Range | null } | null = null;
  if (!item.power) {
    const p = ctx.part(key);
    if (p.category === "mcu") result = { provider: USB, rail: null, range: USB_RANGE };
  } else if (ctx.items.has(item.power)) {
    const prov = ctx.part(item.power);
    const consumer = ctx.part(key);
    const provItem = ctx.items.get(item.power)!;
    const rails: RailSpec[] = prov.driver && consumer.motor
      ? [{ v: "in", maxmA: prov.driver.peakA * prov.driver.channels * provItem.qty * 1000, label: "Motor outputs" }]
      : prov.rails ?? [];
    let chosen: RailSpec | undefined;
    if (item.rail != null) chosen = rails.find((r) => r.v === item.rail);
    if (!chosen) {
      const fits = (r: RailSpec) => {
        const rr = railRange(ctx, item.power!, r);
        return rr && consumer.supply.some((s) => rr.min >= s.min - 0.01 && rr.max <= s.max + 0.01);
      };
      chosen = rails.find(fits) ?? rails[0];
    }
    const range = !chosen ? null : prov.driver && consumer.motor ? supplyRange(ctx, item.power) : railRange(ctx, item.power, chosen);
    result = { provider: item.power, rail: chosen ?? null, range };
  }
  ctx.railMemo.set(key, result);
  return result;
}

function supplyRange(ctx: Ctx, key: string): Range | null {
  if (ctx.supplyMemo.has(key)) return ctx.supplyMemo.get(key)!;
  ctx.supplyMemo.set(key, null);
  const p = ctx.part(key);
  let r: Range | null = null;
  if (p.category === "battery" || p.category === "power-source") {
    if (p.sourceV != null) r = typeof p.sourceV === "number" ? { min: p.sourceV, max: p.sourceV } : (ctx.items.get(key)!.setV != null && !p.battery ? { min: ctx.items.get(key)!.setV!, max: ctx.items.get(key)!.setV! } : p.sourceV);
  } else {
    r = resolveRail(ctx, key)?.range ?? null;
  }
  ctx.supplyMemo.set(key, r);
  return r;
}

const consumersOf = (ctx: Ctx, key: string) => ctx.build.items.filter((i) => i.power === key);

/** Current drawn at this item's input (own draw + everything it feeds), in mA. */
function inputDraw(ctx: Ctx, key: string, seen = new Set<string>()): { typ: number; max: number } {
  if (seen.has(key)) return { typ: 0, max: 0 };
  seen.add(key);
  const item = ctx.items.get(key)!;
  const p = ctx.part(key);
  let own = { typ: p.current.typ * item.qty, max: p.current.max * item.qty };
  if (p.motor?.kind === "stepper-bipolar" && p.motor.phaseOhm) {
    const vin = supplyRange(ctx, key);
    if (vin && vin.min > 0) {
      const supplymA = (phasemA: number) => ((2 * (phasemA / 1000) ** 2 * p.motor!.phaseOhm!) / (vin.min * 0.85)) * 1000;
      own = { typ: supplymA(p.current.typ) * item.qty, max: supplymA(p.current.max) * item.qty };
    }
  }
  const down = { typ: 0, max: 0 };
  for (const c of consumersOf(ctx, key)) {
    const d = inputDraw(ctx, c.key, seen);
    down.typ += d.typ;
    down.max += d.max;
  }
  const reg = p.regulator;
  if (reg && reg.topology !== "ldo" && down.max > 0) {
    const vin = supplyRange(ctx, key);
    const vout = typeof reg.vout === "number" ? reg.vout : item.setV;
    if (vin && vout) {
      const eff = reg.efficiency ?? 0.85;
      return {
        typ: own.typ + (down.typ * vout) / (mid(vin) * eff),
        max: own.max + (down.max * vout) / (vin.min * eff),
      };
    }
  }
  return { typ: own.typ + down.typ, max: own.max + down.max };
}

// ─────────────────────────────────────────── fix builders

function pickRegulator(from: Range, targetV: number, loadmA: number): Part | undefined {
  const fits = (p: Part) => {
    const r = p.regulator!;
    const outOk = typeof r.vout === "number" ? Math.abs(r.vout - targetV) < 0.05 : targetV >= r.vout.min && targetV <= r.vout.max;
    if (!outOk || r.maxmA < loadmA * 1.2) return false;
    if (from.max > r.vin.max || from.min < r.vin.min) return false;
    if (r.topology === "ldo") return from.min >= targetV + (r.dropout ?? 0) && (from.max - targetV) * (loadmA / 1000) <= (r.maxDissipationW ?? 0.5);
    if (r.topology === "buck") return from.min >= targetV + (r.dropout ?? 1);
    if (r.topology === "boost") return from.max < targetV;
    return true;
  };
  const rank = (p: Part) => {
    const t = p.regulator!.topology;
    // Prefer fixed-output parts (nothing to mis-trim), then cheapest.
    return (typeof p.regulator!.vout === "number" ? 0 : 10) + (t === "ldo" ? 0 : 2) + p.price / 10;
  };
  return CATALOG.filter((p) => p.regulator && p.category === "regulator" && fits(p)).sort((a, b) => rank(a) - rank(b))[0];
}

function regulatorFix(ctx: Ctx, consumerKey: string, from: Range, targetV: number, loadmA: number): Fix | undefined {
  const item = ctx.items.get(consumerKey)!;
  if (!item.power) return undefined;
  // Try the consumer's current rail first, then every other rail in the build.
  const sources: Array<{ power: string; rail?: number | "in"; range: Range }> = [{ power: item.power, rail: item.rail, range: from }];
  for (const other of ctx.build.items) {
    if (other.key === consumerKey || other.key === item.power) continue;
    const op = ctx.part(other.key);
    if (op.category === "battery" && ctx.build.items.some((c) => c.power === other.key && ctx.part(c.key).charges)) continue;
    for (const r of op.rails ?? []) {
      if (op.driver) continue;
      const rr = railRange(ctx, other.key, r);
      if (rr) sources.push({ power: other.key, rail: op.category === "mcu" ? r.v : undefined, range: rr });
    }
  }
  let reg: Part | undefined;
  let src = sources[0];
  for (const cand of sources) {
    reg = pickRegulator(cand.range, targetV, loadmA);
    if (reg) { src = cand; break; }
  }
  if (!reg) return undefined;
  from = src.range;
  const adjustable = typeof reg.regulator!.vout !== "number";
  return {
    kind: "add",
    label: `Add ${reg.name}${adjustable ? ` set to ${targetV} V` : ""}`,
    item: { partId: reg.id, qty: 1, role: `${targetV} V rail`, power: src.power, rail: src.rail, setV: adjustable ? targetV : undefined, why: `Brings ${fmtV(from)} to ${targetV} V for ${ctx.part(consumerKey).name}.` },
    rewire: [{ key: consumerKey, patch: { power: "$new", rail: undefined } }],
  };
}

function shifterFor(p: Part, needs: "bi" | "up"): Part {
  if (needs === "up") return CATALOG.find((c) => c.id === "74ahct125")!;
  if (p.interfaces.includes("spi") && !p.interfaces.includes("i2c")) return CATALOG.find((c) => c.id === "txs0108e")!;
  return CATALOG.find((c) => c.id === "bss138-4ch")!;
}

function shifterFix(ctx: Ctx, key: string, needs: "bi" | "up"): Fix | undefined {
  const mcu = ctx.mcu;
  if (!mcu) return undefined;
  const sh = shifterFor(ctx.part(key), needs);
  return {
    kind: "add",
    label: `Add ${sh.name}`,
    item: { partId: sh.id, qty: 1, role: "Level shifter", power: mcu.key, why: `Translates between ${ctx.part(key).name} and the ${ctx.part(mcu.key).name}.` },
    rewire: [{ key, patch: { via: "$new" } }],
  };
}

/** A same-job part that natively runs at the MCU's logic level. */
function nativeAlternative(p: Part, logicV: number): Part | undefined {
  const shared = (c: Part) => c.tags.filter((t) => p.tags.includes(t)).length;
  return CATALOG.filter(
    (c) =>
      c.id !== p.id &&
      c.category === p.category &&
      shared(c) >= 2 &&
      c.supply.some((s) => logicV >= s.min && logicV <= s.max) &&
      (c.logic === "vcc" || (typeof c.logic === "number" && Math.abs(c.logic - logicV) < 0.4)),
  ).sort((a, b) => shared(b) - shared(a) || a.price - b.price)[0];
}

/** An MCU rail at `v`, if the MCU offers one with room. */
function mcuRail(ctx: Ctx, v: number): RailSpec | undefined {
  if (!ctx.mcu) return undefined;
  return (ctx.part(ctx.mcu.key).rails ?? []).find((r) => {
    const rr = railRange(ctx, ctx.mcu!.key, r);
    return rr && Math.abs(rr.max - v) < 0.3;
  });
}

// ─────────────────────────────────────────── checks

function checkSupplies(ctx: Ctx) {
  for (const item of ctx.build.items) {
    const p = ctx.part(item.key);
    if (p.category === "battery" || p.category === "power-source" || p.supply.length === 0) continue;
    // Motors behind a PWM driver are voltage-checked by checkMotors (duty cycle can derate them).
    if (p.motor && p.motor.kind !== "servo" && item.via) continue;
    const res = resolveRail(ctx, item.key);
    if (!res) {
      issue(ctx, "warning", "NO_POWER", [item.key], `${p.name} isn't connected to power`, `Nothing in the build supplies ${p.name}. Pick which rail feeds it.`);
      continue;
    }
    const r = res.range;
    if (!r) {
      issue(ctx, "error", "RAIL_UNSET", [item.key, res.provider], `Output voltage not set on ${ctx.part(res.provider).name}`, `${ctx.part(res.provider).name} is adjustable; set its output before connecting ${p.name}.`);
      continue;
    }
    // Regulator-specific input rules.
    const reg = p.regulator;
    if (reg && p.category !== "charger") {
      const vout = typeof reg.vout === "number" ? reg.vout : item.setV;
      if (vout != null) {
        if ((reg.topology === "ldo" || reg.topology === "buck") && r.max < vout + (reg.dropout ?? 0) - 0.01) {
          const better = pickRegulator(r, vout, inputDraw(ctx, item.key).max);
          issue(ctx, "error", "REG_HEADROOM", [item.key], `${p.name} can't make ${vout} V from ${fmtV(r)}`, `A ${reg.topology === "ldo" ? "linear" : "buck"} regulator needs at least ${(vout + (reg.dropout ?? 0)).toFixed(2)} V in. Use a boost or buck-boost converter.`,
            better ? { kind: "swap", key: item.key, partId: better.id, label: `Swap to ${better.name}` } : undefined);
          continue;
        }
        if ((reg.topology === "ldo" || reg.topology === "buck") && r.min < vout + (reg.dropout ?? 0) - 0.01) {
          issue(ctx, "warning", "REG_DROPOUT", [item.key], `${p.name} drops out below ${(vout + (reg.dropout ?? 0)).toFixed(2)} V`, `Its input ranges ${fmtV(r)}; near the bottom the ${vout} V output sags. A buck-boost holds ${vout} V across the whole range.`);
        }
        if (reg.topology === "boost" && r.max > vout + 0.05) {
          issue(ctx, "error", "BOOST_DIRECTION", [item.key], `${p.name} can't step ${fmtV(r)} down to ${vout} V`, `A boost converter only raises voltage; with a higher input the output just follows the input.`);
          continue;
        }
      }
    }

    const fullFit = p.supply.find((s) => r.min >= s.min - 0.01 && r.max <= s.max + 0.01);
    if (fullFit) continue;
    const overlap = p.supply.find((s) => r.max >= s.min && r.min <= s.max);
    const maxAllowed = Math.max(...p.supply.map((s) => s.max));
    const load = inputDraw(ctx, item.key).max;
    // A part with an input range that contains a common rail can get its own regulator.
    const target = [5, 3.3].find((v) => p.supply.some((s) => v >= s.min && v <= s.max)) ?? mid(p.supply[0]);
    if (r.max > maxAllowed + 0.01 && !(overlap && r.min <= maxAllowed)) {
      issue(ctx, "error", "OVERVOLTAGE", [item.key], `${fmtV(r)} will damage ${p.name}`, `${p.name} accepts ${p.supply.map((s) => `${s.min}–${s.max} V (${s.label})`).join(" or ")}, but its rail delivers ${fmtV(r)}.`, regulatorFix(ctx, item.key, r, target, load));
    } else if (r.max > maxAllowed + 0.01) {
      issue(ctx, "error", "OVERVOLTAGE", [item.key], `${p.name} sees up to ${r.max.toFixed(1)} V (max ${maxAllowed} V)`, `Its rail swings ${fmtV(r)}; the top of that range exceeds what ${p.name} tolerates.`, regulatorFix(ctx, item.key, r, target, load));
    } else if (!overlap) {
      issue(ctx, "error", "UNDERVOLTAGE", [item.key], `${p.name} won't run on ${fmtV(r)}`, `It needs ${p.supply.map((s) => `${s.min}–${s.max} V`).join(" or ")}.`, regulatorFix(ctx, item.key, r, target, load));
    } else {
      const s = overlap;
      issue(ctx, "warning", "MARGINAL_SUPPLY", [item.key], `${p.name} only works for part of the ${fmtV(r)} range`, `It needs ${s.min}–${s.max} V. ${r.min < s.min ? `As the supply falls below ${s.min} V it will brown out.` : ""}`, regulatorFix(ctx, item.key, r, target, load));
    }
  }
}

function checkBudgets(ctx: Ctx): RailReport[] {
  const reports: RailReport[] = [];
  const providers = new Set(ctx.build.items.map((i) => resolveRail(ctx, i.key)?.provider).filter(Boolean) as string[]);
  for (const prov of providers) {
    const consumers = ctx.build.items.filter((i) => resolveRail(ctx, i.key)?.provider === prov);
    const byRail = new Map<string, BuildItem[]>();
    for (const c of consumers) {
      const label = resolveRail(ctx, c.key)?.rail?.label ?? "USB 5 V";
      byRail.set(label, [...(byRail.get(label) ?? []), c]);
    }
    for (const [label, list] of byRail) {
      const res = resolveRail(ctx, list[0].key)!;
      const capacity = prov === USB ? USB_MA : (() => {
        const p = ctx.part(prov);
        const railCap = res.rail?.maxmA ?? 0;
        return p.regulator ? Math.min(railCap, p.regulator.maxmA) : railCap;
      })();
      const load = list.reduce((a, c) => { const d = inputDraw(ctx, c.key); return { typ: a.typ + d.typ, max: a.max + d.max }; }, { typ: 0, max: 0 });
      // An MCU board's own regulator also feeds the MCU itself.
      if (prov !== USB && ctx.part(prov).category === "mcu" && res.rail && res.rail.v !== "in") {
        load.typ += ctx.part(prov).current.typ;
        load.max += ctx.part(prov).current.max;
      }
      const v = res.range ?? { min: 0, max: 0 };
      reports.push({ provider: prov, label, v, loadTypmA: round(load.typ), loadMaxmA: round(load.max), capacitymA: round(capacity), consumers: list.map((c) => c.key) });
      const provName = prov === USB ? "USB port" : ctx.part(prov).name;
      if (capacity > 0 && load.max > capacity) {
        const motorish = list.some((c) => ctx.part(c.key).motor || ctx.part(c.key).category === "motor-driver");
        issue(ctx, load.typ > capacity ? "error" : "warning", "OVERCURRENT", [prov, ...list.map((c) => c.key)], `${provName} (${label}) overloaded: ${round(load.max)} mA peak vs ${capacity} mA`,
          `Typical ${round(load.typ)} mA, worst case ${round(load.max)} mA${motorish ? " (motor stall included)" : ""}. Expect brownouts and resets at peaks.`,
          prov !== USB ? upgradeFix(ctx, prov, load.max) : undefined);
      } else if (capacity > 0 && load.max > capacity * 0.8) {
        issue(ctx, "info", "TIGHT_BUDGET", [prov], `${provName} (${label}) is at ${Math.round((load.max / capacity) * 100)} % of capacity`, `Leave headroom; regulators run hot near their limit.`);
      }
    }
  }
  return reports;
}

function upgradeFix(ctx: Ctx, prov: string, loadmA: number): Fix | undefined {
  const p = ctx.part(prov);
  if (p.category === "power-source" && typeof p.sourceV === "number") {
    const bigger = CATALOG.filter((c) => c.category === "power-source" && c.sourceV === p.sourceV && (c.sourcemA ?? 0) >= loadmA * 1.1).sort((a, b) => a.price - b.price)[0];
    return bigger ? { kind: "swap", key: prov, partId: bigger.id, label: `Swap to ${bigger.name}` } : undefined;
  }
  if (p.category !== "regulator") return undefined;
  const target = typeof p.regulator!.vout === "number" ? p.regulator!.vout : ctx.items.get(prov)!.setV;
  const vin = supplyRange(ctx, prov);
  if (!target || !vin) return undefined;
  const better = CATALOG.filter((c) => c.regulator && c.category === "regulator" && c.regulator.maxmA >= loadmA * 1.2)
    .filter((c) => (typeof c.regulator!.vout === "number" ? Math.abs(c.regulator!.vout - target) < 0.05 : target >= c.regulator!.vout.min && target <= c.regulator!.vout.max))
    .filter((c) => vin.min >= c.regulator!.vin.min && vin.max <= c.regulator!.vin.max && (c.regulator!.topology !== "boost" || vin.max < target) && (c.regulator!.topology === "boost" || c.regulator!.topology === "buck-boost" || vin.min >= target + (c.regulator!.dropout ?? 0.5)))
    .sort((a, b) => a.price - b.price)[0];
  return better ? { kind: "swap", key: prov, partId: better.id, label: `Swap to ${better.name}` } : undefined;
}

function checkThermal(ctx: Ctx) {
  for (const item of ctx.build.items) {
    const p = ctx.part(item.key);
    const reg = p.regulator;
    if (!reg || reg.topology !== "ldo" || typeof reg.vout !== "number") continue;
    const vin = supplyRange(ctx, item.key);
    if (!vin) continue;
    const out = consumersOf(ctx, item.key).reduce((a, c) => a + inputDraw(ctx, c.key).typ, 0);
    const watts = Math.max(0, vin.max - reg.vout) * (out / 1000);
    const limit = reg.maxDissipationW ?? 1;
    if (watts > limit) {
      const buck = CATALOG.find((c) => c.id === "mp1584")!;
      issue(ctx, watts > limit * 1.5 ? "error" : "warning", "THERMAL", [item.key], `${p.name} will burn ${watts.toFixed(2)} W as heat`,
        `Linear regulators turn (${vin.max.toFixed(1)} − ${reg.vout}) V × ${Math.round(out)} mA into heat; this package handles ~${limit} W. A buck converter wastes ~10 % instead.`,
        vin.min >= reg.vout + 1 ? { kind: "patch", key: item.key, patch: { partId: buck.id, setV: reg.vout }, label: `Swap to ${buck.name} set to ${reg.vout} V` } : undefined);
    }
  }
}

function ioVoltage(ctx: Ctx, key: string): number | null {
  const p = ctx.part(key);
  if (typeof p.logic === "number") return p.logic;
  if (p.logic === "vcc") return supplyRange(ctx, key)?.max ?? null;
  return null;
}

function checkLogic(ctx: Ctx) {
  const mcu = ctx.mcu;
  if (!mcu) return;
  const m = ctx.part(mcu.key).mcu!;
  const mv = m.logicV;
  for (const item of ctx.build.items) {
    if (item.key === mcu.key) continue;
    const p = ctx.part(item.key);
    if (isPowerOnly(p) || p.category === "level-shifter" || p.category === "mcu") continue;
    if (p.interfaces.length === 0) continue;

    if (item.via) {
      const via = ctx.items.get(item.via);
      if (!via) continue;
      const vp = ctx.part(via.key);
      if (vp.shifter && p.interfaces.includes("i2c") && !vp.shifter.i2cSafe) {
        issue(ctx, "warning", "SHIFTER_I2C", [item.key, via.key], `${vp.name} is unreliable on I²C`, `Auto-direction shifters fight I²C pull-ups. Use a BSS138-based shifter.`, { kind: "swap", key: via.key, partId: "bss138-4ch", label: "Swap to BSS138 shifter" });
      }
      continue;
    }

    // Motor drivers / relays / anything that only listens: can the MCU's HIGH reach their threshold?
    const vih = p.driver?.vih ?? p.vih;
    const io = ioVoltage(ctx, item.key);
    if (vih != null && vih > mv * 0.95) {
      issue(ctx, "warning", "LOGIC_VIH", [item.key], `${ctx.part(mcu.key).name}'s ${mv} V HIGH is below ${p.name}'s ${vih} V threshold`,
        `It may ignore or flicker on commands. A 74AHCT125 buffer lifts the signal to 5 V.`, shifterFix(ctx, item.key, p.direction === "in" ? "up" : "bi"));
    }
    if (io == null) continue;

    const analogOnly = p.interfaces.every((i) => i === "analog");
    if (p.interfaces.includes("analog")) {
      const amax = p.analogMaxV ?? io;
      if (amax > m.adcMaxV + 0.1) {
        issue(ctx, m.fiveVTolerant || amax <= mv + 0.3 ? "warning" : "error", "ADC_RANGE", [item.key], `${p.name}'s analog output (up to ${amax} V) exceeds the ADC's ${m.adcMaxV} V`,
          `Readings will clip${m.fiveVTolerant ? "" : " and the pin can be damaged"}. Put a divider on the signal (e.g. 10 kΩ / 20 kΩ for 5 V → 3.3 V) or use a 5 V-referenced ADC like the ADS1115 powered at 5 V.`);
      }
      if (analogOnly) continue;
    }

    if (io > mv + 0.5 && p.direction !== "in" && !m.fiveVTolerant) {
      // Best fix: run the part at the MCU's voltage if it can; else a native-3.3 V twin; else a shifter.
      const rail = mcuRail(ctx, mv);
      const canRunLow = p.logic === "vcc" && p.supply.some((s) => mv >= s.min && mv <= s.max);
      const alt = nativeAlternative(p, mv);
      const fix: Fix | undefined = canRunLow && rail
        ? { kind: "patch", key: item.key, patch: { power: mcu.key, rail: rail.v }, label: `Power ${p.name} from the ${mv} V rail` }
        : alt ? { kind: "swap", key: item.key, partId: alt.id, label: `Swap to ${alt.name}` }
        : shifterFix(ctx, item.key, "bi");
      issue(ctx, "error", "LOGIC_OVERVOLT_MCU", [item.key, mcu.key], `${p.name} drives ${io.toFixed(1)} V into ${mv} V pins`,
        `${ctx.part(mcu.key).name} GPIO is not 5 V-tolerant; ${p.interfaces.includes("i2c") ? "its I²C pull-ups" : "its outputs"} will push current into the MCU's protection diodes.`, fix);
    } else if (io < mv - 0.5) {
      if (!p.fiveVTolerant) {
        const i2cOnly = p.interfaces.every((i) => i === "i2c");
        issue(ctx, i2cOnly ? "warning" : "error", "LOGIC_OVERVOLT_PART", [item.key, mcu.key], `${mv} V signals into ${p.name}'s ${io.toFixed(1)} V inputs`,
          i2cOnly
            ? `I²C is open-drain so it often works, but the MCU's internal pull-ups go to ${mv} V and the bus HIGH (${io.toFixed(1)} V) is below a ${mv} V MCU's 0.7×VCC threshold. A BSS138 shifter makes it in-spec.`
            : `Its inputs aren't ${mv} V-tolerant and can be damaged.`, shifterFix(ctx, item.key, "bi"));
      } else if (io < mv * 0.6 && p.direction !== "in") {
        issue(ctx, "warning", "LOGIC_LOW_HIGH", [item.key], `${p.name}'s ${io} V HIGH may not register on ${mv} V inputs`, `The MCU needs ~${(mv * 0.6).toFixed(1)} V for a reliable HIGH.`, shifterFix(ctx, item.key, "bi"));
      }
    }
  }
}

function checkI2c(ctx: Ctx): Analysis["i2cMap"] {
  const devs: Array<{ item: string; device: string; options: number[] }> = [];
  for (const item of ctx.build.items) {
    const p = ctx.part(item.key);
    if (!p.i2c) continue;
    const via = item.via ? ctx.items.get(item.via) : undefined;
    if (via && via.partId === "tca9548a") continue; // sits on its own mux channel
    for (let n = 0; n < item.qty; n++) for (const d of p.i2c) devs.push({ item: item.key, device: item.qty > 1 ? `${d.name} #${n + 1}` : d.name, options: d.addresses });
  }
  const order = [...devs.keys()].sort((a, b) => devs[a].options.length - devs[b].options.length);
  const assigned = new Array<number | null>(devs.length).fill(null);
  const used = new Set<number>();
  const solve = (i: number): boolean => {
    if (i === order.length) return true;
    const d = devs[order[i]];
    for (const a of d.options) {
      if (used.has(a)) continue;
      used.add(a); assigned[order[i]] = a;
      if (solve(i + 1)) return true;
      used.delete(a); assigned[order[i]] = null;
    }
    return false;
  };
  if (!solve(0)) {
    // Find the clashing items: those whose every option is taken by another fixed device.
    const counts = new Map<number, string[]>();
    for (const d of devs) if (d.options.length <= 2) for (const a of d.options) counts.set(a, [...(counts.get(a) ?? []), d.item]);
    const clash = [...counts.entries()].filter(([, v]) => new Set(v).size > 1 || v.length > devs.find((d) => d.item === v[0])!.options.length).flatMap(([, v]) => v);
    const keys = [...new Set(clash.length ? clash : devs.map((d) => d.item))];
    const victim = keys[keys.length - 1];
    const victimItem = ctx.items.get(victim)!;
    const hasMux = ctx.build.items.find((i) => i.partId === "tca9548a");
    const fix: Fix = hasMux
      ? { kind: "patch", key: victim, patch: { via: hasMux.key }, label: `Move ${ctx.part(victim).name} onto the mux` }
      : { kind: "add", label: "Add TCA9548A I²C multiplexer", item: { partId: "tca9548a", qty: 1, role: "I²C multiplexer", power: ctx.mcu?.key, why: "Separates devices that share an I²C address." }, rewire: [{ key: victim, patch: { via: "$new" } }] };
    issue(ctx, "error", "I2C_CONFLICT", keys, `I²C address clash: ${keys.map((k) => ctx.part(k).name).join(" & ")}`,
      `${victimItem.qty > 1 ? `${victimItem.qty}× ` : ""}devices on one bus can't all get unique addresses (options: ${devs.filter((d) => keys.includes(d.item)).map((d) => `${d.device} ${d.options.map(hex).join("/")}`).join("; ")}).`, fix);
    // Best-effort map: greedy.
    const taken = new Set<number>();
    return devs.map((d) => { const a = d.options.find((o) => !taken.has(o)) ?? null; if (a != null) taken.add(a); return { item: d.item, device: d.device, address: a }; });
  }
  return devs.map((d, i) => ({ item: d.item, device: d.device, address: assigned[i] }));
}

export const hex = (a: number) => `0x${a.toString(16).toUpperCase().padStart(2, "0")}`;

function checkResources(ctx: Ctx): Analysis["pins"] {
  const mcu = ctx.mcu;
  if (!mcu) return { used: 0, available: null };
  const m = ctx.part(mcu.key).mcu!;
  let used = 0, i2c = false, spi = false, uarts = 0, analog = 0;
  const uartUsers: string[] = [];
  for (const item of ctx.build.items) {
    if (item.key === mcu.key) continue;
    const p = ctx.part(item.key);
    if (isPowerOnly(p) || p.category === "level-shifter") continue;
    if (item.via && ctx.items.get(item.via)?.partId === "tca9548a") { i2c = true; continue; }
    used += p.pins * item.qty;
    if (p.interfaces.includes("i2c")) i2c = true;
    else if (p.interfaces.includes("spi")) spi = true;
    else if (p.interfaces.includes("uart")) { uarts += item.qty; used += 2 * item.qty; uartUsers.push(item.key); }
    if (p.interfaces.includes("analog") && !p.interfaces.includes("i2c")) analog += item.qty;
  }
  used += (i2c ? 2 : 0) + (spi ? 3 : 0);
  if (used > m.gpio) {
    const bigger = CATALOG.filter((c) => c.mcu && c.mcu.gpio >= used && c.mcu.logicV === m.logicV).sort((a, b) => a.price - b.price)[0];
    issue(ctx, "error", "PINS", [mcu.key], `Needs ${used} GPIO; ${ctx.part(mcu.key).name} has ${m.gpio}`, `Free pins by moving parts to I²C, or use a bigger board.`, bigger ? { kind: "swap", key: mcu.key, partId: bigger.id, label: `Swap to ${bigger.name}` } : undefined);
  }
  if (uarts > m.uarts) {
    issue(ctx, m.uarts === 0 || uarts - m.uarts === 1 ? "warning" : "error", "UARTS", [mcu.key, ...uartUsers], `${uarts} serial device${uarts > 1 ? "s" : ""}, ${m.uarts} free hardware UART${m.uarts === 1 ? "" : "s"}`,
      m.uarts === 0 ? `The only UART is tied to USB. Use SoftwareSerial (≤ 57600 baud reliably).` : `Use a software serial port for the extra device, or a board with more UARTs.`);
  }
  if (analog > m.adcChannels) {
    issue(ctx, "error", "ADC_COUNT", [mcu.key], `${analog} analog inputs, ${m.adcChannels} ADC channels`, `Add an ADS1115 for more analog inputs.`, { kind: "add", label: "Add ADS1115 ADC", item: { partId: "ads1115-adafruit", qty: 1, role: "Extra analog inputs", power: mcu.key } });
  }
  return { used, available: m.gpio };
}

const channelsFor = (k: string) => (k === "stepper-bipolar" ? 2 : k === "stepper-unipolar" ? 4 : 1);

export function pickDriver(motor: Part, supply: Range | null, qty = 1): Part | undefined {
  const m = motor.motor!;
  const need = channelsFor(m.kind) * qty;
  return CATALOG.filter((c) => c.driver && c.driver.drives.includes(m.kind) && c.driver.maxA >= m.runA && c.driver.channels >= Math.min(need, c.driver.channels))
    .filter((c) => !supply || (supply.min >= c.driver!.vm.min - 0.01 && supply.max <= c.driver!.vm.max + 0.01))
    .filter((c) => !(m.kind === "dc" && c.id === "uln2003" && m.stallA > 0.5))
    .sort((a, b) => {
      // Prefer: enough peak for stall, enough channels in one board, low drop, then price.
      const score = (c: Part) => (c.driver!.peakA >= m.stallA ? 0 : 5) + (c.driver!.channels >= need ? 0 : 3) + c.driver!.dropV + c.price / 5 + (c.id === "d4184-mosfet" && need > 1 ? 4 : 0);
      return score(a) - score(b);
    })[0];
}

function checkMotors(ctx: Ctx) {
  const driverUse = new Map<string, number>();
  for (const item of ctx.build.items) {
    const p = ctx.part(item.key);
    const m = p.motor;
    if (!m) continue;
    if (m.kind === "servo") {
      const res = resolveRail(ctx, item.key);
      if (res && res.provider !== USB && ctx.part(res.provider).category === "mcu") {
        issue(ctx, "warning", "SERVO_ON_BOARD", [item.key], `${p.name} is powered through the ${ctx.part(res.provider).name}`,
          `A stalling servo pulls ${m.stallA} A through the board's regulator and USB port, causing resets. Give servos their own 5–6 V supply with a shared ground.`);
      }
      continue;
    }
    const via = item.via ? ctx.items.get(item.via) : undefined;
    const dp = via ? ctx.part(via.key) : undefined;
    if (!via || !dp?.driver) {
      const supply = item.power ? supplyRange(ctx, item.power) : null;
      const drv = pickDriver(p, supply, item.qty) ?? pickDriver(p, null, item.qty);
      issue(ctx, "error", "MOTOR_NO_DRIVER", [item.key], `${p.name} needs a motor driver`,
        `GPIO pins source ~20 mA; this motor wants ${m.runA} A (stall ${m.stallA} A) and kicks back inductive spikes.`,
        drv ? { kind: "add", label: `Add ${drv.name}`, item: { partId: drv.id, qty: 1, role: "Motor driver", power: item.power ?? findRoot(ctx), why: `Drives ${p.name}.` }, rewire: [{ key: item.key, patch: { via: "$new", power: "$new" } }] } : undefined);
      continue;
    }
    const d = dp.driver;
    if (!d.drives.includes(m.kind)) {
      const drv = pickDriver(p, supplyRange(ctx, via.key), item.qty);
      issue(ctx, "error", "DRIVER_KIND", [item.key, via.key], `${dp.name} can't drive a ${m.kind.replace("-", " ")}`, `Pick a driver built for this motor type.`, drv ? { kind: "swap", key: via.key, partId: drv.id, label: `Swap to ${drv.name}` } : undefined);
      continue;
    }
    driverUse.set(via.key, (driverUse.get(via.key) ?? 0) + channelsFor(m.kind) * item.qty);
    if (m.kind === "stepper-bipolar" && m.runA > d.maxA && m.runA <= d.peakA) {
      const drv = pickDriver(p, supplyRange(ctx, via.key), item.qty);
      issue(ctx, "warning", "DRIVER_CURRENT", [item.key, via.key], `${p.name} is rated ${m.runA} A/phase; ${dp.name} does ${d.maxA} A without cooling`,
        `Set the driver's current limit to ${d.maxA} A (less torque) and add a heatsink, or use a stronger driver.`, drv && drv.id !== dp.id ? { kind: "swap", key: via.key, partId: drv.id, label: `Swap to ${drv.name}` } : undefined);
    } else if (m.runA > d.maxA) {
      const drv = pickDriver(p, supplyRange(ctx, via.key), item.qty);
      issue(ctx, "error", "DRIVER_CURRENT", [item.key, via.key], `${p.name} draws ${m.runA} A; ${dp.name} handles ${d.maxA} A`, `The driver will overheat or shut down.`, drv && drv.id !== dp.id ? { kind: "swap", key: via.key, partId: drv.id, label: `Swap to ${drv.name}` } : undefined);
    } else if (m.stallA > d.peakA) {
      issue(ctx, "warning", "DRIVER_STALL", [item.key, via.key], `Stall current ${m.stallA} A exceeds ${dp.name}'s ${d.peakA} A peak`, `Fine while running; avoid stalling, or the driver's protection will trip.`);
    }
    const vin = supplyRange(ctx, via.key);
    if (vin && m.kind !== "stepper-bipolar") {
      const atMotor = { min: vin.min - d.dropV, max: vin.max - d.dropV };
      if (atMotor.max > m.ratedV.max * 1.2) {
        issue(ctx, "warning", "MOTOR_OVERVOLT", [item.key], `${p.name} gets ~${atMotor.max.toFixed(1)} V (rated ${m.ratedV.max} V)`, `Cap the PWM duty to ~${Math.round((m.ratedV.max / atMotor.max) * 100)} % or lower the motor supply.`);
      } else if (atMotor.min < m.ratedV.min) {
        issue(ctx, "warning", "MOTOR_UNDERVOLT", [item.key], `${p.name} gets only ~${Math.max(0, atMotor.min).toFixed(1)} V`, `${dp.name} drops ${d.dropV} V${d.dropV >= 1.5 ? " (bipolar transistors)" : ""}; the motor will be weak.${d.dropV >= 1.5 ? " A MOSFET driver like the TB6612FNG fixes this." : ""}`,
          d.dropV >= 1.5 && p.motor!.kind === "dc" ? (() => { const alt = pickDriver(p, vin, item.qty); return alt && alt.id !== dp.id ? { kind: "swap" as const, key: via.key, partId: alt.id, label: `Swap to ${alt.name}` } : undefined; })() : undefined);
      }
    }
  }
  for (const [key, used] of driverUse) {
    const it = ctx.items.get(key)!;
    const cap = ctx.part(key).driver!.channels * it.qty;
    if (used > cap) {
      const need = Math.ceil(used / ctx.part(key).driver!.channels);
      issue(ctx, "error", "DRIVER_CHANNELS", [key], `${ctx.part(key).name} has ${cap} channel${cap > 1 ? "s" : ""}; motors need ${used}`, `Each DC motor uses 1 channel, a bipolar stepper 2, a unipolar stepper 4.`, { kind: "patch", key, patch: { qty: need }, label: `Use ${need}× ${ctx.part(key).name}` });
    }
  }
}

function findRoot(ctx: Ctx): string | undefined {
  return ctx.build.items.find((i) => ["battery", "power-source"].includes(ctx.part(i.key).category))?.key;
}

function checkBatteries(ctx: Ctx) {
  for (const item of ctx.build.items) {
    const p = ctx.part(item.key);
    const b = p.battery;
    if (!b) continue;
    const chargers = ctx.build.items.filter((c) => c.power === item.key && ctx.part(c.key).charges);
    for (const c of chargers) {
      const cp = ctx.part(c.key);
      if (!cp.charges!.includes(b.chemistry) || b.cells !== 1) {
        issue(ctx, "error", "CHARGER_MISMATCH", [c.key, item.key], `${cp.name} can't charge a ${b.cells}S ${b.chemistry} pack`, `It's a single-cell Li-ion charger. Multi-cell packs need a balance charger or a BMS board.`);
      }
    }
    if (b.rechargeable && chargers.length === 0) {
      if (b.cells === 1) {
        const direct = consumersOf(ctx, item.key).filter((c) => !ctx.part(c.key).charges);
        issue(ctx, "warning", "NO_CHARGER", [item.key], `Nothing charges or protects the ${p.name}`, `Add a protected charger so the cell isn't over-discharged.`,
          { kind: "add", label: "Add TP4056 protected charger", item: { partId: "tp4056-protected", qty: 1, role: "Charger + protection", power: item.key, why: "USB charging and over-discharge cut-off." }, rewire: direct.map((d) => ({ key: d.key, patch: { power: "$new" } })) });
      } else {
        issue(ctx, "info", "NO_CHARGER", [item.key], `${p.name} needs an external balance charger`, `Multi-cell packs shouldn't be charged in-circuit without a BMS.`);
      }
    }
  }
}

// ─────────────────────────────────────────── entry point

export function analyze(build: Build): Analysis {
  const items = new Map(build.items.map((i) => [i.key, i]));
  const unknown = build.items.filter((i) => !getPart(i.partId));
  const known: Build = { ...build, items: build.items.filter((i) => getPart(i.partId)) };
  const ctx: Ctx = {
    build: known,
    items: new Map(known.items.map((i) => [i.key, i])),
    part: (k) => getPart(items.get(k)!.partId)!,
    mcu: known.items.find((i) => getPart(i.partId)!.category === "mcu"),
    issues: [],
    supplyMemo: new Map(),
    railMemo: new Map(),
  };
  for (const u of unknown) issue(ctx, "error", "UNKNOWN_PART", [u.key], `Unknown part "${u.partId}"`, `Not in the catalog.`);
  for (const i of known.items) if (i.power && i.power !== USB && !ctx.items.has(i.power)) issue(ctx, "error", "BAD_WIRE", [i.key], `${ctx.part(i.key).name} is powered by missing item "${i.power}"`, `Rewire it to an existing rail.`);
  for (const i of known.items) if (i.via && !ctx.items.has(i.via)) issue(ctx, "error", "BAD_WIRE", [i.key], `${ctx.part(i.key).name} routes through missing item "${i.via}"`, ``, { kind: "patch", key: i.key, patch: { via: undefined }, label: "Connect directly" });

  if (!ctx.mcu) issue(ctx, "warning", "NO_MCU", [], "No microcontroller", "Nothing reads the sensors or drives the outputs. Add a controller board.");

  checkSupplies(ctx);
  const rails = checkBudgets(ctx);
  checkThermal(ctx);
  checkLogic(ctx);
  const i2cMap = checkI2c(ctx);
  const pins = checkResources(ctx);
  checkMotors(ctx);
  checkBatteries(ctx);

  if (ctx.mcu && !ctx.mcu.power) {
    issue(ctx, "info", "USB_POWERED", [ctx.mcu.key], "Powered from the USB cable", "No supply chosen, so the board is assumed to run from a USB port (500 mA).");
  }

  let batteryHours: number | null = null;
  const battery = known.items.find((i) => ctx.part(i.key).battery);
  if (battery) {
    const draw = inputDraw(ctx, battery.key).typ;
    if (draw > 0) batteryHours = round((ctx.part(battery.key).battery!.capacitymAh * battery.qty * 0.8) / draw, 1);
  }

  const supplyOf: Record<string, Range | null> = {};
  const drawOf: Record<string, { typ: number; max: number }> = {};
  for (const i of known.items) {
    supplyOf[i.key] = supplyRange(ctx, i.key);
    const d = inputDraw(ctx, i.key);
    drawOf[i.key] = { typ: round(d.typ, 1), max: round(d.max, 1) };
  }

  const sev = { error: 0, warning: 1, info: 2 } as const;
  ctx.issues.sort((a, b) => sev[a.severity] - sev[b.severity]);
  return {
    ok: !ctx.issues.some((i) => i.severity === "error"),
    issues: ctx.issues,
    rails,
    i2cMap,
    pins,
    cost: round(known.items.reduce((a, i) => a + ctx.part(i.key).price * i.qty, 0), 2),
    batteryHours,
    supplyOf,
    drawOf,
  };
}

function round(n: number, d = 0) {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}
