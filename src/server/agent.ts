import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { analyze, autoFix, CATALOG, getPart, plan, searchParts, type Analysis, type Build, type Part } from "@/core";

// Claude as the planner. It gets the deterministic draft as a starting point and
// three tools backed by the same engine: search the catalog, inspect a part, and
// check a build. It finishes by submitting a build; the server re-checks it.

export type AgentEvent =
  | { type: "status"; text: string }
  | { type: "tool"; name: string; text: string }
  | { type: "result"; source: "ai" | "rules"; build: Build; analysis: Analysis; steps: Array<{ issue: string; fix: string }>; notes?: string };

const MODEL = "claude-opus-5-5";

const itemSchema = z.object({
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
const buildSchema = z.object({
  title: z.string(),
  summary: z.string().describe("One or two sentences describing the build"),
  items: z.array(itemSchema).min(1),
});

const compactPart = (p: Part) => ({
  id: p.id, name: p.name, category: p.category, price: p.price,
  supply: p.supply.map((s) => `${s.min}-${s.max}V ${s.label}`), logic: p.logic, fiveVTolerant: p.fiveVTolerant ?? false,
  currentmA: p.current, interfaces: p.interfaces, i2c: p.i2c?.map((d) => `${d.name}@${d.addresses.map((a) => "0x" + a.toString(16)).join("/")}`),
  rails: p.rails?.map((r) => `${r.v === "in" ? "pass-through/adjustable" : r.v + "V"} ${r.maxmA}mA (${r.label})`),
  tags: p.tags,
});

const compactAnalysis = (a: Analysis) => ({
  ok: a.ok,
  issues: a.issues.map((i) => ({ severity: i.severity, code: i.code, items: i.items, title: i.title, detail: i.detail, fix: i.fix })),
  rails: a.rails.map((r) => `${r.provider} ${r.label}: ${r.loadMaxmA}/${r.capacitymA} mA peak, ${r.v.min}-${r.v.max} V → ${r.consumers.join(", ")}`),
  i2c: a.i2cMap.map((m) => `${m.device}=${m.address == null ? "UNASSIGNED" : "0x" + m.address.toString(16)}`),
  pins: a.pins, cost: a.cost, batteryHours: a.batteryHours,
});

// Stable, cacheable catalog index for the system prompt (sorted, no volatile data).
const CATALOG_INDEX = CATALOG.map((p) => {
  const sup = p.supply.map((s) => `${s.min}-${s.max}V`).join("|") || "-";
  const lg = typeof p.logic === "number" ? `${p.logic}V` : p.logic;
  return `${p.id} | ${p.category} | ${p.name} | supply ${sup} | logic ${lg} | ${p.interfaces.join(",") || "-"} | $${p.price}`;
}).join("\n");

const SYSTEM = `You are Partsmith's hardware planner: an experienced electronics engineer who turns a maker's project description into a parts list that works electrically, the way PCPartPicker does for PCs.

You can only use parts from the catalog below (by id). Build model:
- Every item has a unique key. "power" names the item whose rail feeds it (battery, power supply, regulator, charger, or the MCU board's rails: pick rail 3.3 or "in" for the board's pass-through/5V). Batteries and power supplies have no power field. A USB-powered MCU has no power field.
- Motors (DC, stepper) go through a motor driver: set both "via" and "power" to the driver's key, and power the driver from the battery/PSU. Servos take power from a 5-6 V rail directly (never the MCU's 3.3 V rail).
- Signals that need level translation go "via" a level shifter.
- Adjustable regulators need setV.

How to work:
1. Read the requirements and the draft build you are given. The draft came from a rule-based planner; keep what's right, fix what's wrong, and add what the user asked for that it missed (honour every part, voltage, quantity and constraint the user named).
2. Use search_parts and get_part when you need options or specs. Prefer parts that natively match the MCU's logic level over adding level shifters.
3. Call check_build on your candidate. Resolve every error; resolve warnings when a reasonable part choice can. Each issue includes a suggested fix you may apply.
4. Call submit_build exactly once with the final build. Then reply with 2-4 short sentences for the user: the key choices and anything they must do by hand (e.g. set a trimmer, add a pull-up). No markdown headings.

Catalog (id | category | name | supply | logic | interfaces | est. price):
${CATALOG_INDEX}`;

export async function runAgent(text: string, emit: (e: AgentEvent) => void): Promise<void> {
  const draft = plan(text);
  const fallback = (why: string) => {
    emit({ type: "status", text: why });
    emit({ type: "result", source: "rules", build: draft.build, analysis: draft.analysis, steps: draft.steps });
  };

  let client: Anthropic;
  try {
    client = new Anthropic();
  } catch {
    return fallback("AI planner offline (no Claude credentials); used the rules engine.");
  }

  let submitted: Build | null = null;
  let lastChecked: Build | null = null;

  const searchTool = betaZodTool({
    name: "search_parts",
    description: "Search the parts catalog. Returns ranked parts with key electrical specs. Filter by category/tags/voltage to find options that fit the build.",
    inputSchema: z.object({
      text: z.string().optional().describe("Free text, e.g. 'temperature humidity' or a part number"),
      category: z.enum(["mcu", "sensor", "display", "comms", "storage", "motor-driver", "actuator", "regulator", "power-source", "battery", "charger", "level-shifter", "input", "io-expander"]).optional(),
      tags: z.array(z.string()).optional(),
      supplyV: z.number().optional().describe("Only rank up parts that run on this supply voltage"),
      logicV: z.number().optional().describe("The MCU's logic level, to prefer natively compatible parts"),
      maxPrice: z.number().optional(),
    }),
    run: async (q) => {
      emit({ type: "tool", name: "search_parts", text: `Searching ${[q.category, q.text, ...(q.tags ?? [])].filter(Boolean).join(" · ") || "catalog"}` });
      const hits = searchParts({ ...q, limit: 8 });
      return JSON.stringify(hits.map((h) => ({ ...compactPart(h.part), why: h.reasons })));
    },
  });

  const getTool = betaZodTool({
    name: "get_part",
    description: "Full specs and engineering notes for one catalog part.",
    inputSchema: z.object({ id: z.string() }),
    run: async ({ id }) => {
      const p = getPart(id);
      emit({ type: "tool", name: "get_part", text: `Reading ${p?.name ?? id}` });
      return p ? JSON.stringify(p) : `No part "${id}". Use search_parts.`;
    },
  });

  const checkTool = betaZodTool({
    name: "check_build",
    description: "Run the compatibility engine on a candidate build: power tree, current budgets, regulator heat, logic levels, I2C addresses, pins, motor drivers. Returns issues with suggested fixes.",
    inputSchema: buildSchema,
    run: async (b) => {
      lastChecked = b as Build;
      const a = analyze(b as Build);
      const e = a.issues.filter((i) => i.severity === "error").length;
      emit({ type: "tool", name: "check_build", text: e ? `Checking build: ${e} error${e > 1 ? "s" : ""} to resolve` : `Checking build: compatible` });
      return JSON.stringify(compactAnalysis(a));
    },
  });

  const submitTool = betaZodTool({
    name: "submit_build",
    description: "Submit the final build. Call once, after check_build shows no errors (or explain any unavoidable error in your reply).",
    inputSchema: buildSchema,
    run: async (b) => {
      submitted = b as Build;
      emit({ type: "tool", name: "submit_build", text: "Finalising build" });
      return JSON.stringify(compactAnalysis(analyze(b as Build)));
    },
  });

  emit({ type: "status", text: "Planning with Claude" });
  try {
    const runner = client.beta.messages.toolRunner({
      model: MODEL,
      max_tokens: 16000,
      max_iterations: 14,
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
      // On a policy decline, the API re-runs the request on a fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      cache_control: { type: "ephemeral" },
      system: SYSTEM,
      tools: [searchTool, getTool, checkTool, submitTool],
      messages: [{
        role: "user",
        content: `Project: ${text}\n\nDraft build from the rules planner:\n${JSON.stringify(draft.build, null, 1)}\n\nDraft analysis:\n${JSON.stringify(compactAnalysis(draft.analysis))}`,
      }],
    });

    let finalText = "";
    for await (const message of runner) {
      if (message.stop_reason === "refusal") return fallback("Claude declined this request; used the rules engine.");
      for (const block of message.content) if (block.type === "text") finalText = block.text;
    }

    const chosen: Build | null = submitted ?? lastChecked;
    if (!chosen) return fallback("Claude didn't return a build; used the rules engine.");
    // Server-side guarantee: re-run the engine and apply any remaining safe fixes.
    const fixed = autoFix(chosen);
    emit({ type: "result", source: "ai", build: fixed.build, analysis: fixed.analysis, steps: fixed.steps, notes: finalText.trim() || undefined });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) return fallback("AI planner offline (no valid Claude credentials); used the rules engine.");
    if (err instanceof Anthropic.RateLimitError) return fallback("Claude is rate-limited right now; used the rules engine.");
    if (err instanceof Anthropic.APIError) return fallback(`Claude API error ${err.status ?? ""}; used the rules engine.`);
    if (err instanceof Error && /api key|auth|credential/i.test(err.message)) return fallback("AI planner offline (no Claude credentials); used the rules engine.");
    throw err;
  }
}
