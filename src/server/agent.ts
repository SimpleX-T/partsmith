import { z } from "zod";
import { autoFix, plan } from "../core";
import { compactAnalysis, plannerTools, SYSTEM_PROMPT, type AgentEvent, type PlannerTool } from "./tools";

export type { AgentEvent } from "./tools";

// Planner on Hugging Face Inference Providers (OpenAI-compatible router).
// The caller passes the token (Worker secret HF_TOKEN) and an optional preferred model.
// HF picks a provider per request; if a model errors, the next one in the chain takes over.

const ROUTER = "https://router.huggingface.co/v1/chat/completions";
// Measured on the router, Dec 2026: DeepSeek-V4.1-Flash ~100 s and thorough; gpt-oss-120b ~60 s but thinner;
// GLM-5.3 thorough but often 3+ min. The page already shows the rules draft, so quality wins over speed here.
const DEFAULT_MODELS = ["deepseek-ai/DeepSeek-V4.1-Flash", "openai/gpt-oss-120b", "zai-org/GLM-5.3"];
const MAX_TURNS = 14;

interface ToolCall { id: string; type: "function"; function: { name: string; arguments: string } }
type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

function toOpenAiTool(t: PlannerTool) {
  const { $schema: _drop, ...parameters } = z.toJSONSchema(t.schema) as Record<string, unknown>;
  return { type: "function" as const, function: { name: t.name, description: t.description, parameters } };
}

const shortName = (model: string) => model.split("/").pop()!.split(":")[0];

/** Run one tool call: parse JSON, validate against the schema, execute. Errors go back to the model. */
async function execute(call: ToolCall, tools: PlannerTool[]): Promise<string> {
  const tool = tools.find((t) => t.name === call.function.name);
  if (!tool) return `Error: no tool named "${call.function.name}". Available: ${tools.map((t) => t.name).join(", ")}.`;
  let args: unknown;
  try {
    args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
  } catch {
    return "Error: arguments were not valid JSON. Send a single JSON object matching the tool's schema.";
  }
  const parsed = tool.schema.safeParse(args);
  if (!parsed.success) return `Error: invalid arguments. ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`;
  try {
    return await tool.run(parsed.data);
  } catch (e) {
    return `Error: ${e instanceof Error ? e.message : "tool failed"}`;
  }
}

class RouterError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function complete(token: string, model: string, messages: ChatMessage[], tools: ReturnType<typeof toOpenAiTool>[]) {
  const res = await fetch(ROUTER, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, tools, tool_choice: "auto", max_tokens: 8000, temperature: 0.2 }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new RouterError(res.status, body.slice(0, 300));
  }
  const j = (await res.json()) as { choices?: Array<{ message: { content: string | null; tool_calls?: ToolCall[] }; finish_reason: string }> };
  const choice = j.choices?.[0];
  if (!choice) throw new RouterError(502, "empty response");
  return choice;
}

export interface AgentConfig {
  token?: string;
  model?: string;
}

export async function runAgent(text: string, emit: (e: AgentEvent) => void, config: AgentConfig): Promise<void> {
  const draft = plan(text);
  const fallback = (why: string) => {
    emit({ type: "status", text: why });
    emit({ type: "result", source: "rules", build: draft.build, analysis: draft.analysis, steps: draft.steps });
  };

  const token = config.token;
  if (!token) return fallback("AI planner offline (no HF_TOKEN); used the rules engine.");

  // Usable build right away; the AI result replaces it when it lands.
  emit({ type: "result", source: "rules", draft: true, build: draft.build, analysis: draft.analysis, steps: draft.steps });

  const models = config.model ? [config.model, ...DEFAULT_MODELS.filter((m) => m !== config.model)] : DEFAULT_MODELS;
  const { tools, state } = plannerTools(emit);
  const wireTools = tools.map(toOpenAiTool);
  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `Project: ${text}\n\nDraft build from the rules planner:\n${JSON.stringify(draft.build, null, 1)}\n\nDraft analysis:\n${JSON.stringify(compactAnalysis(draft.analysis))}` },
  ];

  let m = 0;
  let finalText = "";
  emit({ type: "status", text: `Draft ready. ${shortName(models[0])} is reviewing it (about 1–2 min); you can keep working.` });

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    let choice;
    try {
      choice = await complete(token, models[m], messages, wireTools);
    } catch (e) {
      const status = e instanceof RouterError ? e.status : 0;
      if (status === 401 || status === 403) return fallback("Hugging Face rejected the token; used the rules engine.");
      if (status === 402) return fallback("Hugging Face credits are used up for this month; used the rules engine.");
      if (m + 1 < models.length) {
        m++;
        emit({ type: "status", text: `Model unavailable (${status || "timeout"}); switching to ${shortName(models[m])}` });
        turn--;
        continue;
      }
      if (state.submitted || state.lastChecked) break;
      return fallback(`Hugging Face router error ${status || "timeout"}; used the rules engine.`);
    }

    const msg = choice.message;
    const calls = msg.tool_calls ?? [];
    messages.push({ role: "assistant", content: msg.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) });
    if (!calls.length) {
      finalText = (msg.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      if (state.submitted || turn === MAX_TURNS - 1) break;
      // Answered in text without submitting: ask once for the tool call.
      messages.push({ role: "user", content: "Call submit_build with the final build now." });
      continue;
    }
    for (const call of calls) messages.push({ role: "tool", tool_call_id: call.id, content: await execute(call, tools) });
    if (state.submitted && calls.every((c) => c.function.name === "submit_build")) {
      // One more turn for the short summary, then stop.
      try {
        const last = await complete(token, models[m], messages, wireTools);
        finalText = (last.message.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      } catch { /* summary is optional */ }
      break;
    }
  }

  const chosen = state.submitted ?? state.lastChecked;
  if (!chosen) return fallback(`${shortName(models[m])} didn't return a build; used the rules engine.`);
  // Server-side guarantee: re-check and apply any remaining safe fixes.
  const fixed = autoFix(chosen);
  emit({ type: "result", source: "ai", model: shortName(models[m]), build: fixed.build, analysis: fixed.analysis, steps: fixed.steps, notes: finalText || undefined });
}
