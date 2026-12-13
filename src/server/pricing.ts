import { getPart } from "../core/catalog";
import type { Part } from "../core/types";

// Live distributor pricing (USD). Runs in the Cloudflare Worker, which holds the keys:
//   DIGIKEY_CLIENT_ID + DIGIKEY_CLIENT_SECRET  (Product Information API v4, client credentials)
//   MOUSER_API_KEY                              (Search API v1)

export interface PricingEnv {
  DIGIKEY_CLIENT_ID?: string;
  DIGIKEY_CLIENT_SECRET?: string;
  MOUSER_API_KEY?: string;
  /** Testing aid: "digikey" or "mouser" to use only one source. */
  PRICING_ONLY?: string;
}

export interface Quote {
  source: "digikey" | "mouser";
  unitPrice: number;
  currency: "USD";
  stock: number | null;
  url: string;
  mpn: string;
}

const TTL = 30 * 60 * 1000;
const cache = new Map<string, { at: number; quote: Quote | null }>();

export const pricingEnabled = (env: PricingEnv) => ({
  digikey: !!(env.DIGIKEY_CLIENT_ID && env.DIGIKEY_CLIENT_SECRET),
  mouser: !!env.MOUSER_API_KEY,
});

/**
 * Only parts sold under exactly this MPN get live prices. Generic modules have no single listing,
 * and breakout boards carry the chip's MPN, so the distributor price would be the bare IC.
 */
export const priceable = (p: Part) => !p.breakout && p.manufacturer !== "Generic" && !p.manufacturer.includes("(module)");

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Same part, same maker. Short numeric MPNs ("2122") must match exactly; long ones may carry packaging suffixes. */
export function sameListing(p: Part, mpn: string | undefined, manufacturer: string | undefined): boolean {
  if (!mpn || !manufacturer) return false;
  const want = norm(p.mpn), got = norm(mpn);
  const mpnOk = got === want || (want.length >= 6 && got.startsWith(want));
  const maker = norm(p.manufacturer.split(/[ (]/)[0]);
  return mpnOk && norm(manufacturer).includes(maker);
}

let dkToken: { value: string; exp: number } | null = null;
async function digikeyToken(env: PricingEnv): Promise<string> {
  if (dkToken && dkToken.exp > Date.now() + 60_000) return dkToken.value;
  const res = await fetch("https://api.digikey.com/v1/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.DIGIKEY_CLIENT_ID!, client_secret: env.DIGIKEY_CLIENT_SECRET!, grant_type: "client_credentials" }),
  });
  if (!res.ok) throw new Error(`DigiKey auth ${res.status}`);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  dkToken = { value: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return dkToken.value;
}

async function digikey(p: Part, env: PricingEnv): Promise<Quote | null> {
  const res = await fetch("https://api.digikey.com/products/v4/search/keyword", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${await digikeyToken(env)}`,
      "X-DIGIKEY-Client-Id": env.DIGIKEY_CLIENT_ID!,
      "X-DIGIKEY-Locale-Currency": "USD",
    },
    body: JSON.stringify({ Keywords: `${p.manufacturer.split(" (")[0]} ${p.mpn}`, Limit: 10, Offset: 0 }),
  });
  if (!res.ok) return null;
  const j = (await res.json()) as { Products?: Array<{ ManufacturerProductNumber?: string; Manufacturer?: { Name?: string }; UnitPrice?: number; QuantityAvailable?: number; ProductUrl?: string }> };
  const hit = j.Products?.find((x) => x.UnitPrice && sameListing(p, x.ManufacturerProductNumber, x.Manufacturer?.Name));
  if (!hit) return null;
  return { source: "digikey", unitPrice: hit.UnitPrice!, currency: "USD", stock: hit.QuantityAvailable ?? null, url: hit.ProductUrl ?? searchUrls(p).DigiKey, mpn: hit.ManufacturerProductNumber! };
}

async function mouser(p: Part, env: PricingEnv): Promise<Quote | null> {
  const res = await fetch(`https://api.mouser.com/api/v1/search/keyword?apiKey=${encodeURIComponent(env.MOUSER_API_KEY!)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ SearchByKeywordRequest: { keyword: p.mpn, records: 10, startingRecord: 0, searchOptions: "InStock" } }),
  });
  if (!res.ok) return null;
  const j = (await res.json()) as { SearchResults?: { Parts?: Array<{ ManufacturerPartNumber?: string; Manufacturer?: string; PriceBreaks?: Array<{ Quantity: number; Price: string; Currency: string }>; AvailabilityInStock?: string; ProductDetailUrl?: string }> } };
  for (const hit of j.SearchResults?.Parts ?? []) {
    if (!sameListing(p, hit.ManufacturerPartNumber, hit.Manufacturer)) continue;
    const brk = hit.PriceBreaks?.find((b) => b.Quantity === 1) ?? hit.PriceBreaks?.[0];
    if (!brk || brk.Currency !== "USD") continue;
    const price = parseFloat(brk.Price.replace(/[^0-9.]/g, ""));
    if (!Number.isFinite(price) || price <= 0) continue;
    return { source: "mouser", unitPrice: price, currency: "USD", stock: hit.AvailabilityInStock ? parseInt(hit.AvailabilityInStock, 10) : null, url: hit.ProductDetailUrl ?? searchUrls(p).Mouser, mpn: hit.ManufacturerPartNumber! };
  }
  return null;
}

export async function quote(partId: string, env: PricingEnv): Promise<Quote | null> {
  const hit = cache.get(partId);
  if (hit && Date.now() - hit.at < TTL) return hit.quote;
  const p = getPart(partId);
  if (!p || !priceable(p)) return null;
  const on = pricingEnabled(env);
  let q: Quote | null = null;
  try {
    if (on.digikey && env.PRICING_ONLY !== "mouser") q = await digikey(p, env);
    if (!q && on.mouser && env.PRICING_ONLY !== "digikey") q = await mouser(p, env);
  } catch {
    q = null;
  }
  cache.set(partId, { at: Date.now(), quote: q });
  return q;
}

export function searchUrls(p: Part) {
  const k = encodeURIComponent(p.manufacturer === "Generic" ? p.name.split(" (")[0] : p.mpn);
  return {
    DigiKey: `https://www.digikey.com/en/products/result?keywords=${k}`,
    Mouser: `https://www.mouser.com/c/?q=${k}`,
    LCSC: `https://www.lcsc.com/search?q=${k}`,
  };
}
