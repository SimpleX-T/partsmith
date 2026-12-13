import { getPart, type Build, type Category, type Part, type Range } from "@/core";

// Reference designators, the way a schematic labels parts.
const PREFIX: Record<Category, string> = {
  mcu: "U", sensor: "U", display: "DS", comms: "U", storage: "U", "motor-driver": "U", actuator: "M",
  regulator: "VR", "power-source": "J", battery: "BT", charger: "U", "level-shifter": "U", input: "SW", "io-expander": "U",
};

export function designators(build: Build): Record<string, string> {
  const counts: Record<string, number> = {};
  const out: Record<string, string> = {};
  // Number in power-flow order so U1 is the controller's neighbourhood, not random.
  for (const g of GROUPS) {
    for (const it of build.items) {
      const p = getPart(it.partId);
      if (!p || groupOf(p) !== g.id) continue;
      let pre = PREFIX[p.category];
      if (p.tags.includes("buzzer")) pre = "LS";
      if (p.id === "pot-10k") pre = "RV";
      counts[pre] = (counts[pre] ?? 0) + 1;
      out[it.key] = `${pre}${counts[pre]}`;
    }
  }
  return out;
}

export const GROUPS = [
  { id: "power", label: "Power", hint: "Where the energy comes from and how it's regulated" },
  { id: "control", label: "Controller", hint: "Runs your code" },
  { id: "sensing", label: "Sensing", hint: "Measures the world" },
  { id: "interface", label: "Display & input", hint: "What you see and touch" },
  { id: "comms", label: "Comms & storage", hint: "Talks, logs, keeps time" },
  { id: "motion", label: "Motion & switching", hint: "Moves things, switches loads" },
  { id: "signal", label: "Signal conditioning", hint: "Translates between voltage levels" },
] as const;
export type GroupId = (typeof GROUPS)[number]["id"];

export function groupOf(p: Part): GroupId {
  switch (p.category) {
    case "power-source": case "battery": case "charger": case "regulator": return "power";
    case "mcu": return "control";
    case "sensor": case "io-expander": return "sensing";
    case "display": case "input": return "interface";
    case "comms": case "storage": return "comms";
    case "motor-driver": case "actuator": return "motion";
    case "level-shifter": return "signal";
  }
}

export const fmtV = (r: Range | null | undefined) =>
  !r ? "—" : Math.abs(r.max - r.min) < 0.05 ? `${trim(r.max)} V` : `${trim(r.min)}–${trim(r.max)} V`;
export const fmtmA = (n: number) =>
  n >= 1000 ? `${trim(n / 1000, 2)} A` : n >= 10 ? `${Math.round(n)} mA` : n >= 0.1 || n === 0 ? `${trim(n, 1)} mA` : `${trim(n * 1000, 1)} µA`;
export const fmtUSD = (n: number) => `$${n.toFixed(2)}`;
function trim(n: number, d = 1) {
  return Number(n.toFixed(d)).toString();
}

export function encodeBuild(b: Build): string {
  const json = JSON.stringify(b);
  return btoa(String.fromCharCode(...new TextEncoder().encode(json))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function decodeBuild(s: string): Build | null {
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const b = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))) as Build;
    return Array.isArray(b.items) ? b : null;
  } catch {
    return null;
  }
}
