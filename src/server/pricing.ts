import { getPart, type Part } from "@/core";

// Live distributor pricing. Enabled per provider when its credentials exist:
//   DIGIKEY_CLIENT_ID + DIGIKEY_CLIENT_SECRET  (Product Information API v4, client-credentials)
//   MOUSER_API_KEY                              (Search API v1)
// Without keys the UI shows catalog estimates plus distributor search links.

export interface Quote {
  source: "digikey" | "mouser";
  unitPrice: number;
  currency: string;
  stock: number | null;
  url: string;
  mpn: string;
}

const TTL = 30 * 60 * 1000;
const cache = new Map<string, { at: number; quote: Quote | null }>();

export const pricingEnabled = () => ({
  digikey: !!(process.env.DIGIKEY_CLIENT_ID && process.env.DIGIKEY_CLIENT_SECRET),
  mouser: !!process.env.MOUSER_API_KEY,
});

/** Generic modules (HC-SR04, L298N boards) have no single distributor listing. */
const distributorQuery = (p: Part) => (p.manufacturer === "Generic" || p.manufacturer.includes("(module)") ? null : `${p.manufacturer.split(" ")[0]} ${p.mpn}`);

let dkToken: { value: string; exp: number } | null = null;
async function digikeyToken(): Promise<string> {
  if (dkToken && dkToken.exp > Date.now() + 60_000) return dkToken.value;
  const res = await fetch("https://api.digikey.com/v1/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.DIGIKEY_CLIENT_ID!, client_secret: process.env.DIGIKEY_CLIENT_SECRET!, grant_type: "client_credentials" }),
  });
  if (!res.ok) throw new Error(`DigiKey auth ${res.status}`);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  dkToken = { value: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return dkToken.value;
}

async function digikey(p: Part): Promise<Quote | null> {
  const q = distributorQuery(p);
  if (!q) return null;
  const res = await fetch("https://api.digikey.com/products/v4/search/keyword", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${await digikeyToken()}`,
      "X-DIGIKEY-Client-Id": process.env.DIGIKEY_CLIENT_ID!,
      "X-DIGIKEY-Locale-Currency": "USD",
    },
    body: JSON.stringify({ Keywords: q, Limit: 5, Offset: 0 }),
  });
  if (!res.ok) return null;
  const j = (await res.json()) as { Products?: Array<{ ManufacturerProductNumber?: string; UnitPrice?: number; QuantityAvailable?: number; ProductUrl?: string }> };
  const want = p.mpn.toLowerCase();
  const hit = j.Products?.find((x) => x.ManufacturerProductNumber?.toLowerCase().startsWith(want)) ?? null;
  if (!hit || !hit.UnitPrice) return null;
  return { source: "digikey", unitPrice: hit.UnitPrice, currency: "USD", stock: hit.QuantityAvailable ?? null, url: hit.ProductUrl ?? searchUrls(p).digikey, mpn: hit.ManufacturerProductNumber! };
}

async function mouser(p: Part): Promise<Quote | null> {
  const q = distributorQuery(p);
  if (!q) return null;
  const res = await fetch(`https://api.mouser.com/api/v1/search/keyword?apiKey=${encodeURIComponent(process.env.MOUSER_API_KEY!)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ SearchByKeywordRequest: { keyword: p.mpn, records: 5, startingRecord: 0, searchOptions: "InStock" } }),
  });
  if (!res.ok) return null;
  const j = (await res.json()) as { SearchResults?: { Parts?: Array<{ ManufacturerPartNumber?: string; PriceBreaks?: Array<{ Quantity: number; Price: string; Currency: string }>; AvailabilityInStock?: string; ProductDetailUrl?: string }> } };
  const want = p.mpn.toLowerCase();
  const hit = j.SearchResults?.Parts?.find((x) => x.ManufacturerPartNumber?.toLowerCase().startsWith(want));
  const brk = hit?.PriceBreaks?.find((b) => b.Quantity === 1) ?? hit?.PriceBreaks?.[0];
  if (!hit || !brk) return null;
  const price = parseFloat(brk.Price.replace(/[^0-9.,]/g, "").replace(",", "."));
  if (!Number.isFinite(price)) return null;
  return { source: "mouser", unitPrice: price, currency: brk.Currency, stock: hit.AvailabilityInStock ? parseInt(hit.AvailabilityInStock, 10) : null, url: hit.ProductDetailUrl ?? searchUrls(p).mouser, mpn: hit.ManufacturerPartNumber! };
}

export async function quote(partId: string): Promise<Quote | null> {
  const hit = cache.get(partId);
  if (hit && Date.now() - hit.at < TTL) return hit.quote;
  const p = getPart(partId);
  if (!p) return null;
  const on = pricingEnabled();
  let q: Quote | null = null;
  try {
    if (on.digikey) q = await digikey(p);
    if (!q && on.mouser) q = await mouser(p);
  } catch {
    q = null;
  }
  cache.set(partId, { at: Date.now(), quote: q });
  return q;
}

export function searchUrls(p: Part) {
  const k = encodeURIComponent(p.manufacturer === "Generic" ? p.name.split(" (")[0] : p.mpn);
  return {
    digikey: `https://www.digikey.com/en/products/result?keywords=${k}`,
    mouser: `https://www.mouser.com/c/?q=${k}`,
    lcsc: `https://www.lcsc.com/search?q=${k}`,
    aliexpress: `https://www.aliexpress.com/wholesale?SearchText=${k}`,
  };
}
