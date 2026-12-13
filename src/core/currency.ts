// Country → currency, and USD-based exchange rates. Shared by the Worker (which knows the
// visitor's country from Cloudflare) and the browser (which formats with Intl).

const EURO = "AT BE CY DE EE ES FI FR GR HR IE IT LT LU LV MT NL PT SI SK AD MC SM VA ME XK";
const TABLE = `${EURO.split(" ").map((c) => `${c}:EUR`).join(" ")}
US:USD PR:USD EC:USD SV:USD PA:USD GU:USD VI:USD TL:USD ZW:USD
NG:NGN GH:GHS KE:KES ZA:ZAR EG:EGP MA:MAD TZ:TZS UG:UGX RW:RWF ET:ETB CM:XAF SN:XOF CI:XOF BJ:XOF TG:XOF ML:XOF BF:XOF NE:XOF
DZ:DZD TN:TND ZM:ZMW MW:MWK MZ:MZN AO:AOA BW:BWP NA:NAD SL:SLE LR:LRD GM:GMD
GB:GBP CH:CHF NO:NOK SE:SEK DK:DKK IS:ISK PL:PLN CZ:CZK HU:HUF RO:RON BG:BGN RS:RSD UA:UAH TR:TRY RU:RUB
CA:CAD MX:MXN BR:BRL AR:ARS CL:CLP CO:COP PE:PEN UY:UYU JM:JMD TT:TTD DO:DOP CR:CRC GT:GTQ
IN:INR PK:PKR BD:BDT LK:LKR NP:NPR CN:CNY HK:HKD TW:TWD JP:JPY KR:KRW SG:SGD MY:MYR ID:IDR TH:THB VN:VND PH:PHP
AE:AED SA:SAR QA:QAR KW:KWD BH:BHD OM:OMR IL:ILS JO:JOD LB:LBP IR:IRR IQ:IQD
AU:AUD NZ:NZD FJ:FJD`;

const BY_COUNTRY: Record<string, string> = Object.fromEntries(
  TABLE.split(/\s+/).filter(Boolean).map((pair) => pair.split(":") as [string, string]),
);

export function currencyForCountry(country: string | null | undefined): string {
  return (country && BY_COUNTRY[country.toUpperCase()]) || "USD";
}

/** Currencies offered in the picker, most-used first. */
export const COMMON_CURRENCIES = ["USD", "EUR", "GBP", "NGN", "INR", "CAD", "AUD", "ZAR", "KES", "GHS", "BRL", "JPY", "CNY", "MXN", "TRY", "EGP"];

export interface Rates {
  /** Units of currency per 1 USD. */
  rates: Record<string, number>;
  updated: string;
  source: string;
}

let memo: { at: number; value: Rates } | null = null;
const TTL = 6 * 60 * 60 * 1000;

/** Daily USD rates from ExchangeRate-API's open endpoint (no key; 160+ currencies incl. NGN). */
export async function fetchRates(): Promise<Rates> {
  if (memo && Date.now() - memo.at < TTL) return memo.value;
  const res = await fetch("https://open.er-api.com/v6/latest/USD");
  if (!res.ok) throw new Error(`FX ${res.status}`);
  const j = (await res.json()) as { result: string; rates: Record<string, number>; time_last_update_utc: string };
  if (j.result !== "success" || !j.rates?.USD) throw new Error("FX feed returned no rates");
  const value: Rates = { rates: j.rates, updated: j.time_last_update_utc, source: "ExchangeRate-API" };
  memo = { at: Date.now(), value };
  return value;
}

/** Format a USD amount in another currency. Falls back to USD when the rate is unknown. */
export function formatMoney(usd: number, currency: string, rate: number | undefined, locale?: string): string {
  const code = rate ? currency : "USD";
  const value = usd * (rate ?? 1);
  // Large-unit currencies (NGN, JPY, KRW...) read better without decimals.
  const digits = value >= 1000 || ["JPY", "KRW", "VND", "IDR", "UGX", "TZS", "CLP", "XOF", "XAF", "RWF"].includes(code) ? 0 : 2;
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency: code, currencyDisplay: "narrowSymbol", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  } catch {
    return `${code} ${value.toFixed(digits)}`;
  }
}
