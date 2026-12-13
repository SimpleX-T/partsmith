import { analyze } from "./analyze";
import { CATALOG } from "./catalog";
import { applyFix } from "./fix";
import type { Build, Category, Iface, Part } from "./types";

export interface SearchQuery {
  text?: string;
  category?: Category;
  tags?: string[];
  /** The part must accept this supply voltage on some input. */
  supplyV?: number;
  /** The part's logic must be compatible with this MCU level (native or via VCC). */
  logicV?: number;
  interfaces?: Iface[];
  maxPrice?: number;
  limit?: number;
}

export interface SearchHit {
  part: Part;
  score: number;
  reasons: string[];
}

const tokenize = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9.+\-²₂ ]/g, " ").split(/\s+/).filter((t) => t.length > 1 && !STOP.has(t));
const STOP = new Set(["a", "an", "the", "and", "or", "for", "with", "to", "of", "in", "on", "my", "i", "want", "need", "build", "make", "that", "this", "it", "is", "using", "use", "some", "project", "module", "sensor", "board"]);

const SYNONYMS: Record<string, string[]> = {
  temp: ["temperature"], thermometer: ["temperature"], humid: ["humidity"], weather: ["temperature", "humidity", "pressure"],
  screen: ["display"], lcd: ["display"], oled: ["display", "oled"], tft: ["display", "tft"],
  wifi: ["wifi"], "wi-fi": ["wifi"], internet: ["wifi"], bluetooth: ["bluetooth", "ble"], ble: ["ble"],
  distance: ["distance"], ultrasonic: ["ultrasonic", "distance"], range: ["distance"], obstacle: ["distance", "obstacle"],
  gps: ["gps"], location: ["gps"], tracker: ["gps"], heart: ["heart-rate"], pulse: ["heart-rate"], oxygen: ["spo2"],
  co2: ["co2"], air: ["air-quality"], dust: ["pm2.5"], smoke: ["smoke", "gas"], gas: ["gas"],
  motor: ["motor"], wheel: ["dc-motor", "wheel"], wheels: ["dc-motor", "wheel"], servo: ["servo"], stepper: ["stepper"],
  pump: ["pump"], water: ["pump", "water"], plant: ["plant", "soil"], soil: ["soil"], garden: ["garden"],
  relay: ["relay"], lamp: ["relay"], light: ["light"], led: ["led"], rgb: ["rgb"], neopixel: ["neopixel"],
  sd: ["sd"], log: ["logging"], logger: ["logging"], clock: ["rtc"], time: ["rtc"], rtc: ["rtc"],
  lora: ["lora"], gsm: ["gsm"], sms: ["sms"], ethernet: ["ethernet"], can: ["can"],
  weight: ["weight"], scale: ["scale"], motion: ["motion"], pir: ["pir"], imu: ["imu"], gyro: ["gyroscope"], tilt: ["tilt"],
  mic: ["microphone"], microphone: ["microphone"], sound: ["sound"], buzzer: ["buzzer"], alarm: ["alarm"],
  battery: ["battery"], solar: ["solar"], current: ["current"], power: ["power"], keypad: ["keypad"], knob: ["encoder", "potentiometer"],
};

export function expandTerms(text: string): string[] {
  const out = new Set<string>();
  for (const t of tokenize(text)) {
    out.add(t);
    for (const s of SYNONYMS[t] ?? []) out.add(s);
  }
  return [...out];
}

function logicCompatible(p: Part, mcuV: number): boolean {
  if (p.logic === "none") return true;
  if (p.logic === "vcc") return p.supply.some((s) => mcuV >= s.min && mcuV <= s.max) || (mcuV >= 4.5 && !!p.fiveVTolerant);
  if (Math.abs(p.logic - mcuV) < 0.5) return true;
  if (p.logic < mcuV) return !!p.fiveVTolerant;
  return p.direction === "in";
}

export function searchParts(q: SearchQuery): SearchHit[] {
  const terms = q.text ? expandTerms(q.text) : [];
  const hits: SearchHit[] = [];
  for (const p of CATALOG) {
    if (q.category && p.category !== q.category) continue;
    if (q.maxPrice != null && p.price > q.maxPrice) continue;
    if (q.interfaces?.length && !q.interfaces.some((i) => p.interfaces.includes(i))) continue;
    const reasons: string[] = [];
    let score = 0;
    const hay = `${p.name} ${p.mpn} ${p.manufacturer} ${p.description}`.toLowerCase();
    for (const t of terms) {
      if (p.tags.includes(t)) { score += 3; reasons.push(t); }
      else if (p.mpn.toLowerCase() === t || p.id === t) score += 10;
      else if (hay.includes(t)) score += 1;
    }
    for (const t of q.tags ?? []) if (p.tags.includes(t)) { score += 4; reasons.push(t); }
    if (terms.length && score === 0) continue;
    if (q.tags?.length && !q.tags.some((t) => p.tags.includes(t))) continue;
    if (q.supplyV != null) {
      const ok = p.supply.length === 0 || p.supply.some((s) => q.supplyV! >= s.min && q.supplyV! <= s.max);
      if (!ok) { score -= 6; reasons.push(`won't run on ${q.supplyV} V`); } else if (p.supply.length) { score += 1; reasons.push(`runs on ${q.supplyV} V`); }
    }
    if (q.logicV != null) {
      if (logicCompatible(p, q.logicV)) { score += 2; reasons.push(`${q.logicV} V logic OK`); }
      else { score -= 4; reasons.push(`needs level shifting at ${q.logicV} V`); }
    }
    score -= p.price / 50; // gentle bias to cheaper parts
    hits.push({ part: p, score, reasons });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, q.limit ?? 12);
}

export interface Alternative {
  part: Part;
  errors: number;
  warnings: number;
  priceDelta: number;
}

/** PCPartPicker-style "compatible alternatives": try each candidate in the slot and re-analyze. */
export function alternativesFor(build: Build, key: string, limit = 12): Alternative[] {
  const item = build.items.find((i) => i.key === key);
  if (!item) return [];
  const current = CATALOG.find((p) => p.id === item.partId);
  if (!current) return [];
  const sharedTags = (p: Part) => p.tags.filter((t) => current.tags.includes(t)).length;
  const candidates = CATALOG.filter((p) => p.category === current.category && p.id !== current.id && (current.category === "mcu" || current.category === "regulator" || current.category === "motor-driver" || current.category === "battery" || current.category === "power-source" || sharedTags(p) > 0));
  return candidates
    .map((p) => {
      const a = analyze(applyFix(build, { kind: "swap", key, partId: p.id, label: "" }));
      const mine = a.issues.filter((i) => i.items.includes(key) || current.category === "mcu" || current.category === "regulator" || current.category === "battery" || current.category === "power-source");
      return { part: p, errors: mine.filter((i) => i.severity === "error").length, warnings: mine.filter((i) => i.severity === "warning").length, priceDelta: Math.round((p.price - current.price) * item.qty * 100) / 100, rel: sharedTags(p) };
    })
    .sort((a, b) => a.errors - b.errors || b.rel - a.rel || a.warnings - b.warnings || a.priceDelta - b.priceDelta)
    .slice(0, limit)
    .map(({ rel: _rel, ...rest }) => rest);
}
