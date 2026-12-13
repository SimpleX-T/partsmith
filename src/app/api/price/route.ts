import { pricingEnabled, quote } from "@/server/pricing";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const ids = (new URL(req.url).searchParams.get("ids") ?? "").split(",").filter(Boolean).slice(0, 60);
  const on = pricingEnabled();
  if (!on.digikey && !on.mouser) return Response.json({ live: false, quotes: {} });
  const entries = await Promise.all(ids.map(async (id) => [id, await quote(id)] as const));
  return Response.json({ live: true, quotes: Object.fromEntries(entries.filter(([, q]) => q)) });
}
