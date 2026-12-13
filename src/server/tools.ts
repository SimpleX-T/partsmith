import { z } from "zod";
import { analyze, CATALOG, getPart, searchParts, type Analysis, type Build, type Part } from "../core";

// Planner tools, provider-neutral: a zod schema (validated before running) + a run function.
// Any LLM backend (Hugging Face router, Claude...) wires these into its own tool format.

export type AgentEvent =
  | { type: "status"; text: string }
  | { type: "tool"; name: string; text: string }
  | { type: "result"; source: "ai" | "rules"; model?: string; /** Rules-engine build sent at once while the AI works. */ draft?: boolean; build: Build; analysis: Analysis; steps: Array<{ issue: string; fix: string }>; notes?: string };

export const itemSchema = z.object({
  key: z.string().describe("Unique key within the build, e.g. 'mcu', 'temp-1'"),
  partId: z.string().describe("Catalog part id"),
  qty: z.number().int().min(1).max(64),
  role: z.string().describe("What this part does in the project, in a few words"),
  power: z.string().optional().describe("Key of the item whose rail powers this one. Omit only for batteries/power supplies, or the MCU when USB-powered"),
  rail: z.union([z.number(), z.literal("in")]).optional().describe("Which provider rail: its voltage (e.g. 3.3, 5) or 'in' for pass-through"),
  setV: z.number().optional().describe("Output voltage for adjustable regulators / PD triggers"),
  via: z.string().optional().describe("Key of a level shifter or motor driver the signals pass through"),
  why: z.string().optional().describe("One sentence: why this part"),
});
export const buildSchema = z.object({
  title: z.string(),
  summary: z.string().describe("One or two sentences describing the build"),
  items: z.array(itemSchema).min(1),
});

export const compactPart = (p: Part) => ({
  id: p.id, name: p.name, category: p.category, price: p.price,
  supply: p.supply.map((s) => `${s.min}-${s.max}V ${s.label}`), logic: p.logic, fiveVTolerant: p.fiveVTolerant ?? false,
  currentmA: p.current, interfaces: p.interfaces, i2c: p.i2c?.map((d) => `${d.name}@${d.addresses.map((a) => "0x" + a.toString(16)).join("/")}`),
  rails: p.rails?.map((r) => `${r.v === "in" ? "pass-through/adjustable" : r.v + "V"} ${r.maxmA}mA (${r.label})`),
  tags: p.tags,
});

export const compactAnalysis = (a: Analysis) => ({
  ok: a.ok,
  issues: a.issues.map((i) => ({ severity: i.severity, code: i.code, items: i.items, title: i.title, detail: i.detail, fix: i.fix })),
  rails: a.rails.map((r) => `${r.provider} ${r.label}: ${r.loadMaxmA}/${r.capacitymA} mA peak, ${r.v.min}-${r.v.max} V → ${r.consumers.join(", ")}`),
  i2c: a.i2cMap.map((m) => `${m.device}=${m.address == null ? "UNASSIGNED" : "0x" + m.address.toString(16)}`),
  pins: a.pins, cost: a.cost, batteryHours: a.batteryHours,
});

const CATALOG_INDEX = CATALOG.map((p) => {
  const sup = p.supply.map((s) => `${s.min}-${s.max}V`).join("|") || "-";
  const lg = typeof p.logic === "number" ? `${p.logic}V` : p.logic;
  return `${p.id} | ${p.category} | ${p.name} | supply ${sup} | logic ${lg} | ${p.interfaces.join(",") || "-"} | $${p.price}`;
}).join("\n");

export const SYSTEM_PROMPT = `You are Partsmith's hardware planner: an experienced electronics engineer who turns a maker's project description into a parts list that works electrically, the way PCPartPicker does for PCs.

You can only use parts from the catalog below (by id). Build model:
- Every item has a unique key. "power" names the item whose rail feeds it (battery, power supply, regulator, charger, or the MCU board's rails: pick rail 3.3 or "in" for the board's pass-through/5V). Batteries and power supplies have no power field. A USB-powered MCU has no power field.
- Motors (DC, stepper) go through a motor driver: set both "via" and "power" to the driver's key, and power the driver from the battery/PSU. Servos take power from a 5-6 V rail directly (never the MCU's 3.3 V rail).
- Signals that need level translation go "via" a level shifter.
- Adjustable regulators need setV.

How to work:
1. Read the requirements and the draft build you are given. The draft came from a rule-based planner; keep what's right, fix what's wrong, and add what the user asked for that it missed (honour every part, voltage, quantity and constraint the user named).
2. Use search_parts and get_part when you need options or specs. Prefer parts that natively match the MCU's logic level over adding level shifters.
3. Call check_build on your candidate. Resolve every error; resolve warnings when a reasonable part choice can. Each issue includes a suggested fix you may apply.
4. Call submit_build exactly once with the final build. Then reply with 2-4 short plain sentences for the user: the key choices and anything they must do by hand (e.g. set a trimmer, add a pull-up). No markdown.

Catalog (id | category | name | supply | logic | interfaces | est. price):
${CATALOG_INDEX}`;

export interface PlannerTool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  run: (input: z.infer<S>) => Promise<string> | string;
}

/** Keeps each tool's input type tied to its schema, then erases it for the shared list. */
const tool = <S extends z.ZodType>(t: PlannerTool<S>): PlannerTool => t as unknown as PlannerTool;

/** Tools bound to one planning session; `state` records what the model checked and submitted. */
export function plannerTools(emit: (e: AgentEvent) => void) {
  const state: { submitted: Build | null; lastChecked: Build | null } = { submitted: null, lastChecked: null };
  const tools: PlannerTool[] = [
    tool({
      name: "search_parts",
      description: "Search the parts catalog. Returns ranked parts with key electrical specs. Filter by category/tags/voltage to find options that fit the build.",
      schema: z.object({
        text: z.string().optional().describe("Free text, e.g. 'temperature humidity' or a part number"),
        category: z.enum(["mcu", "sensor", "display", "comms", "storage", "motor-driver", "actuator", "regulator", "power-source", "battery", "charger", "level-shifter", "input", "io-expander"]).optional(),
        tags: z.array(z.string()).optional(),
        supplyV: z.number().optional().describe("Rank up parts that run on this supply voltage"),
        logicV: z.number().optional().describe("The MCU's logic level, to prefer natively compatible parts"),
        maxPrice: z.number().optional(),
      }),
      run: (q) => {
        emit({ type: "tool", name: "search_parts", text: `Searching ${[q.category, q.text, ...(q.tags ?? [])].filter(Boolean).join(" · ") || "catalog"}` });
        return JSON.stringify(searchParts({ ...q, limit: 8 }).map((h) => ({ ...compactPart(h.part), why: h.reasons })));
      },
    }),
    tool({
      name: "get_part",
      description: "Full specs and engineering notes for one catalog part.",
      schema: z.object({ id: z.string() }),
      run: ({ id }) => {
        const p = getPart(id);
        emit({ type: "tool", name: "get_part", text: `Reading ${p?.name ?? id}` });
        return p ? JSON.stringify(p) : `No part "${id}". Use search_parts.`;
      },
    }),
    tool({
      name: "check_build",
      description: "Run the compatibility engine on a candidate build: power tree, current budgets, regulator heat, logic levels, I2C addresses, pins, motor drivers. Returns issues with suggested fixes.",
      schema: buildSchema,
      run: (b) => {
        state.lastChecked = b as Build;
        const a = analyze(b as Build);
        const e = a.issues.filter((i) => i.severity === "error").length;
        emit({ type: "tool", name: "check_build", text: e ? `Checking build: ${e} error${e > 1 ? "s" : ""} to resolve` : "Checking build: compatible" });
        return JSON.stringify(compactAnalysis(a));
      },
    }),
    tool({
      name: "submit_build",
      description: "Submit the final build. Call once, after check_build shows no errors (or explain any unavoidable error in your reply).",
      schema: buildSchema,
      run: (b) => {
        state.submitted = b as Build;
        emit({ type: "tool", name: "submit_build", text: "Finalising build" });
        return JSON.stringify(compactAnalysis(analyze(b as Build)));
      },
    }),
  ];
  return { tools, state };
}
