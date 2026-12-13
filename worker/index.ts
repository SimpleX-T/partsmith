import { currencyForCountry, fetchRates, type Rates } from "../src/core/currency";
import { runAgent, type AgentEvent } from "../src/server/agent";
import { pricingEnabled, quote, type PricingEnv } from "../src/server/pricing";

// Partsmith API on Cloudflare Workers. Holds every secret; the static site on
// GitHub Pages only ever talks to this.
//
//   GET  /fx?currency=XXX     → visitor's currency + rate (from Cloudflare's geo data)
//   GET  /price?ids=a,b&currency=XXX → live distributor quotes, in USD and local currency
//   POST /plan {text}         → NDJSON stream from the Hugging Face planner
//   GET  /health

interface Env extends PricingEnv {
  HF_TOKEN?: string;
  HF_MODEL?: string;
  ALLOWED_ORIGINS: string;
  PLAN_LIMITER: RateLimit;
}

function cors(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get("Origin");
  const allowed = env.ALLOWED_ORIGINS.split(",").map((s) => s.trim());
  if (!origin || !allowed.includes(origin)) return {};
  return { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400", Vary: "Origin" };
}

const json = (body: unknown, init: ResponseInit & { headers?: Record<string, string> } = {}) =>
  new Response(JSON.stringify(body), { ...init, headers: { "Content-Type": "application/json", ...init.headers } });

/** Currency for this request: explicit ?currency= wins, else the visitor's country. */
async function localCurrency(req: Request, url: URL) {
  const country = (req.cf?.country as string | undefined) ?? null;
  const asked = url.searchParams.get("currency")?.toUpperCase();
  let rates: Rates | null = null;
  try {
    rates = await fetchRates();
  } catch {
    rates = null;
  }
  const wanted = asked && /^[A-Z]{3}$/.test(asked) ? asked : currencyForCountry(country);
  const rate = rates?.rates[wanted];
  return rate ? { country, currency: wanted, rate, updated: rates!.updated, source: rates!.source } : { country, currency: "USD", rate: 1, updated: rates?.updated ?? null, source: rates?.source ?? null };
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const h = cors(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });

    if (url.pathname === "/health") {
      return json({ ok: true, ai: !!env.HF_TOKEN, pricing: pricingEnabled(env) }, { headers: h });
    }

    if (url.pathname === "/fx" && req.method === "GET") {
      return json(await localCurrency(req, url), { headers: { ...h, "Cache-Control": "private, max-age=3600" } });
    }

    if (url.pathname === "/price" && req.method === "GET") {
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter((s) => /^[a-z0-9-]{1,40}$/.test(s)).slice(0, 60);
      const fx = await localCurrency(req, url);
      const on = pricingEnabled(env);
      if (!on.digikey && !on.mouser) return json({ live: false, ...fx, quotes: {} }, { headers: h });
      const entries = await Promise.all(ids.map(async (id) => [id, await quote(id, env)] as const));
      const quotes = Object.fromEntries(
        entries.filter(([, q]) => q).map(([id, q]) => [id, { ...q!, localPrice: Math.round(q!.unitPrice * fx.rate * 100) / 100 }]),
      );
      return json({ live: true, ...fx, quotes }, { headers: { ...h, "Cache-Control": "private, max-age=900" } });
    }

    if (url.pathname === "/plan" && req.method === "POST") {
      if (!h["Access-Control-Allow-Origin"] && req.headers.get("Origin")) return json({ error: "This site isn't allowed to use the planner." }, { status: 403 });
      const ip = req.headers.get("CF-Connecting-IP") ?? "unknown";
      const { success } = await env.PLAN_LIMITER.limit({ key: ip });
      if (!success) return json({ error: "Too many plans in a minute. Wait a moment and try again." }, { status: 429, headers: h });

      const body = (await req.json().catch(() => ({}))) as { text?: unknown };
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (text.length < 3) return json({ error: "Describe your project in a few words." }, { status: 400, headers: h });
      if (text.length > 2000) return json({ error: "Keep the description under 2000 characters." }, { status: 400, headers: h });

      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      const enc = new TextEncoder();
      const emit = (e: AgentEvent) => void writer.write(enc.encode(JSON.stringify(e) + "\n"));
      ctx.waitUntil(
        runAgent(text, emit, { token: env.HF_TOKEN, model: env.HF_MODEL })
          .catch((err) => emit({ type: "status", text: `Planner failed: ${err instanceof Error ? err.message : "unknown error"}` }))
          .finally(() => writer.close()),
      );
      return new Response(readable, { headers: { ...h, "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
    }

    return json({ error: "Not found" }, { status: 404, headers: h });
  },
} satisfies ExportedHandler<Env>;
