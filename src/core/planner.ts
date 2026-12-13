import { analyze, pickDriver } from "./analyze";
import { CATALOG, getPart, mustPart } from "./catalog";
import { autoFix, type FixStep, uniqueKey } from "./fix";
import { searchParts } from "./search";
import type { Analysis, Build, BuildItem, Category, Part } from "./types";

// Deterministic planner: sentence → requirements → build → engine-driven fixes.
// It runs with no API key, and it's also the AI agent's starting draft.

export interface Need {
  role: string;
  category: Category;
  tags: string[];
  qty: number;
  partId?: string;
}

export interface Requirements {
  text: string;
  needs: Need[];
  pinned: string[];
  wireless: Array<"wifi" | "ble" | "lora" | "gsm">;
  power: "usb" | "battery" | "wall" | "solar";
  volts: number[];
  mcuPref?: string;
  traits: string[];
}

// Longest aliases first so "esp32-s3" wins over "esp32", "pico w" over "pico".
const ALIASES: Array<[RegExp, string]> = (
  [
    ["esp32-s3|esp32 s3|esp32s3", "esp32-s3-devkitc"], ["esp32-c3|esp32c3|xiao", "xiao-esp32c3"], ["esp32|esp-32|wroom", "esp32-devkitc"],
    ["pico w|pico-w|picow", "rpi-pico-w"], ["raspberry pi pico|rp2040|pico", "rpi-pico"], ["uno r4|r4 wifi", "arduino-uno-r4-wifi"],
    ["arduino uno|uno", "arduino-uno-r3"], ["arduino nano|nano|atmega328", "arduino-nano"], ["blue pill|bluepill|stm32", "stm32-bluepill"],
    ["nrf52840|nrf52|feather", "feather-nrf52840"],
    ["bme280", "bme280-adafruit"], ["sht31|sht3x", "sht31-adafruit"], ["dht22|dht11|am2302|dht", "dht22"], ["ds18b20", "ds18b20-probe"],
    ["mpu-?6050|gy-?521", "mpu6050-gy521"], ["bno055", "bno055-adafruit"], ["vl53l0x|tof sensor|lidar", "vl53l0x-adafruit"],
    ["hc-?sr04", "hc-sr04"], ["tcrt-?5000", "tcrt5000-module"], ["qtr-?8a?|qtr", "qtr-8a"], ["rcwl-?1601", "rcwl-1601"], ["ina219", "ina219-adafruit"], ["acs712", "acs712-5a"], ["max3010[12]", "max30102"],
    ["bh1750", "bh1750"], ["scd4[01]", "scd40-adafruit"], ["pms5003|pms7003", "pms5003"], ["neo-?6m|neo-?m8n", "neo6m-gps"], ["hx711|load cell", "hx711"],
    ["inmp441", "inmp441"], ["hc-?sr501", "hc-sr501"], ["mq-?2\\b", "mq2"], ["ads1115", "ads1115-adafruit"],
    ["ssd1306", "ssd1306-096"], ["sh1106", "sh1106-13"], ["st7789", "st7789-13"], ["ili9341", "ili9341-28"], ["1602|16x2|16 ?× ?2", "lcd1602-i2c"],
    ["e-?paper|e-?ink", "epaper-29"], ["max7219|led matrix", "max7219-matrix"], ["ws2812b?|neopixels?", "ws2812b-strip"],
    ["rfm95w?|sx127[68]|lora", "rfm95w"], ["nrf24(l01)?", "nrf24l01-pa"], ["hc-?0[56]", "hc-05"], ["sim800l?|gsm|sms", "sim800l"],
    ["max485|rs-?485|modbus", "max485"], ["w5500|ethernet", "w5500"], ["mcp2515|can bus|canbus|obd", "mcp2515"],
    ["ds3231|rtc|real[- ]time clock", "ds3231-zs042"], ["sd card|microsd|sd module|data ?logg", "microsd-module"],
    ["l298n?", "l298n"], ["tb6612(fng)?", "tb6612fng"], ["drv8833", "drv8833"], ["drv8825|a4988", "drv8825"], ["tmc2209", "tmc2209"],
    ["uln2003", "uln2003"], ["relays?", "relay-5v-1ch"], ["mosfet", "d4184-mosfet"],
    ["sg90|micro servo", "sg90"], ["mg996r?", "mg996r"], ["28byj(-48)?", "28byj-48"], ["nema ?17|17hs4401", "nema17-17hs4401"],
    ["n20", "n20-motor"], ["tt motor|gear motor|gearmotor", "tt-motor"], ["pump", "pump-5v"], ["buzzer|beeper", "buzzer-passive"],
    ["18650", "cell-18650"], ["lipo|li-po", "lipo-1000"], ["9v battery|pp3", "battery-9v"], ["aa batter(y|ies)", "aa-4x"],
    ["tp4056", "tp4056-protected"], ["ip5306|power bank", "ip5306"], ["lm2596", "lm2596"], ["mp1584", "mp1584"], ["ams1117", "ams1117-33"],
    ["7805", "lm7805"], ["mt3608", "mt3608"], ["xl6009", "xl6009"], ["keypad", "keypad-4x4"], ["rotary encoder|ky-?040", "ky040-encoder"],
    ["potentiometer|\\bpot\\b", "pot-10k"],
  ] as Array<[string, string]>
).map(([re, id]) => [new RegExp(`(?<![a-z0-9])(?:${re})(?![a-z0-9])`, "i"), id]);

// Plain-language features → what to look for.
const FEATURES: Array<{ re: RegExp; need: Omit<Need, "qty">; qty?: (t: string) => number }> = [
  { re: /temp|thermo|weather|climate|greenhouse|incubator/i, need: { role: "Temperature & humidity", category: "sensor", tags: ["temperature", "humidity"] } },
  { re: /humid/i, need: { role: "Temperature & humidity", category: "sensor", tags: ["humidity"] } },
  { re: /pressure|barometer|altitude|altimeter/i, need: { role: "Pressure / altitude", category: "sensor", tags: ["pressure"] } },
  { re: /line[- ]?(follow|track|trac)|follows? (a |the )?line/i, need: { role: "Line sensing", category: "sensor", tags: ["line"] }, qty: (t) => { const m = t.match(/(\d+|two|three|four|five)\s+(ir |line |tcrt\w* )?sensors?/i); const w: Record<string, number> = { two: 2, three: 3, four: 4, five: 5 }; return m ? (w[m[1].toLowerCase()] ?? Math.min(8, parseInt(m[1], 10) || 3)) : 3; } },
  { re: /distance|obstacle|ultrasonic|parking|range ?finder|proximity/i, need: { role: "Distance sensing", category: "sensor", tags: ["distance"] } },
  { re: /heart|pulse|spo2|oxim/i, need: { role: "Heart rate / SpO₂", category: "sensor", tags: ["heart-rate"] } },
  { re: /co2|carbon dioxide|ventilation/i, need: { role: "CO₂", category: "sensor", tags: ["co2"] } },
  { re: /air quality|pm2\.?5|dust|pollution/i, need: { role: "Particulates", category: "sensor", tags: ["pm2.5"] } },
  { re: /smoke|gas leak|lpg|fire/i, need: { role: "Gas / smoke", category: "sensor", tags: ["gas"] } },
  { re: /gps|location|tracker|tracking|navigation/i, need: { role: "GPS", category: "sensor", tags: ["gps"] } },
  { re: /soil|plant|water(ing)? (my )?plants|irrigat|garden/i, need: { role: "Soil moisture", category: "sensor", tags: ["soil"] } },
  { re: /motion|pir|intruder|occupancy|presence/i, need: { role: "Motion detection", category: "sensor", tags: ["pir"] } },
  { re: /balanc|self-balancing|tilt|orientation|gesture|imu|accelero|gyro/i, need: { role: "Motion / orientation", category: "sensor", tags: ["imu"] } },
  { re: /weigh|scale|load cell/i, need: { role: "Weight", category: "sensor", tags: ["load-cell"] } },
  { re: /current|power meter|energy monitor|watt/i, need: { role: "Current / power", category: "sensor", tags: ["current"] } },
  { re: /lux|ambient light|brightness/i, need: { role: "Light level", category: "sensor", tags: ["lux"] } },
  { re: /microphone|\bmic\b|voice|sound level|audio input/i, need: { role: "Microphone", category: "sensor", tags: ["microphone"] } },
  { re: /touch ?screen/i, need: { role: "Touch display", category: "display", tags: ["touch"] } },
  { re: /colou?r (display|screen)|tft/i, need: { role: "Colour display", category: "display", tags: ["color"] } },
  { re: /e-?ink|e-?paper/i, need: { role: "E-paper display", category: "display", tags: ["e-paper"] } },
  { re: /display|screen|oled|show (the )?(reading|value|data)|readout/i, need: { role: "Display", category: "display", tags: ["oled"] } },
  { re: /led strip|rgb|neopixel|addressable|ambilight|mood light/i, need: { role: "RGB lighting", category: "display", tags: ["neopixel"] } },
  { re: /log(ging|ger)?\b|record|sd card/i, need: { role: "Data logging", category: "storage", tags: ["sd"] } },
  { re: /clock|timestamp|schedule|alarm clock|rtc/i, need: { role: "Real-time clock", category: "storage", tags: ["rtc"] } },
  { re: /relay|appliance|lamp|mains|switch (a|the) (light|fan|socket)/i, need: { role: "Mains switching", category: "motor-driver", tags: ["relay"] } },
  { re: /buzzer|beep|alarm|siren/i, need: { role: "Audible alert", category: "actuator", tags: ["buzzer"] } },
  { re: /keypad|pin code|password|door lock/i, need: { role: "Keypad", category: "input", tags: ["keypad"] } },
  { re: /knob|dial|encoder|menu/i, need: { role: "Rotary control", category: "input", tags: ["encoder"] } },
  { re: /pump|water(ing)? (my )?plants|irrigat|fountain/i, need: { role: "Water pump", category: "actuator", tags: ["pump"] } },
  { re: /pan[- ]?tilt/i, need: { role: "Pan/tilt servos", category: "actuator", tags: ["servo"] }, qty: () => 2 },
  { re: /robot(ic)? arm/i, need: { role: "Arm servos", category: "actuator", tags: ["servo", "high-torque"] }, qty: () => 4 },
  { re: /servo/i, need: { role: "Servo", category: "actuator", tags: ["servo"] } },
  { re: /cnc|plotter|3d printer|camera slider|stepper|linear rail/i, need: { role: "Stepper motors", category: "actuator", tags: ["nema17"] }, qty: (t) => (/cnc|3d printer/i.test(t) ? 3 : /plotter/i.test(t) ? 2 : 1) },
  { re: /robot car|rc car|\bcar\b|rover|wheel|line follow|2wd|4wd|robot/i, need: { role: "Drive motors", category: "actuator", tags: ["wheel"] }, qty: (t) => (/4wd|four wheel|4 wheel|4 motor|four motor/i.test(t) ? 4 : 2) },
];

const NUM_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, eight: 8, ten: 10, twelve: 12 };

/** "4 wheels", "two servos", "3x NEMA 17" → count. Ignores "16x2 LCD", "12V", "0.96 inch". */
function qtyNear(text: string, nouns: string[]): number | undefined {
  for (const noun of nouns.filter(Boolean)) {
    const esc = noun.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = text.match(new RegExp(`(?<![\\w.])(\\d{1,2}|${Object.keys(NUM_WORDS).join("|")})(?:\\s*x)?\\s+(?:[a-z-]+\\s+){0,2}${esc}`));
    if (m) {
      const n = Number(m[1]) || NUM_WORDS[m[1]];
      if (n >= 1 && n <= 12) return n;
    }
  }
  return undefined;
}

export function parseRequirements(text: string): Requirements {
  const t = ` ${text.toLowerCase()} `;
  const pinned: string[] = [];
  let rest = t;
  for (const [re, id] of ALIASES) {
    const m = rest.match(re);
    if (m) {
      if (!pinned.includes(id)) pinned.push(id);
      rest = rest.replace(re, " ");
    }
  }
  const volts = [...t.matchAll(/(\d+(?:\.\d+)?)\s*v(?:olts?|dc)?\b/g)].map((m) => parseFloat(m[1])).filter((v) => v > 0 && v <= 60);

  const wireless: Requirements["wireless"] = [];
  if (/wi-?fi|internet|iot|cloud|mqtt|web ?(app|server|page|dashboard)|dashboard|telegram|home assistant|online|remote(ly)? (monitor|control)|email/i.test(t)) wireless.push("wifi");
  if (/bluetooth|\bble\b|phone app|from (my|a) phone/i.test(t)) wireless.push("ble");
  if (/lora|long[- ]range|kilomet|\bkm\b|farm|rural/i.test(t)) wireless.push("lora");
  if (/gsm|sms|text message|cellular|2g|sim card/i.test(t)) wireless.push("gsm");

  const traits: string[] = [];
  if (/wearable|wrist|watch|badge|tiny|small|compact|pocket/i.test(t)) traits.push("tiny");
  if (/low[- ]power|years|months on|sleep|coin cell/i.test(t)) traits.push("low-power");
  if (/beginner|simple|first project|learning|student/i.test(t)) traits.push("beginner");
  if (/camera|machine learning|\bml\b|\bai\b|tensorflow/i.test(t)) traits.push("ml");
  if (/cheap|budget|low[- ]cost|inexpensive/i.test(t)) traits.push("cheap");

  let power: Requirements["power"] = "usb";
  if (/solar/i.test(t)) power = "solar";
  else if (/batter|portable|wireless power|cordless|18650|lipo|li-?ion|wearable|rover|robot car|\bcar\b|drone|handheld|tracker/i.test(t)) power = "battery";
  else if (/wall|adapter|mains|plug|power supply|psu/i.test(t) || volts.some((v) => v >= 9)) power = "wall";

  const needs: Need[] = [];
  const add = (n: Need) => {
    const dup = needs.find((x) => x.role === n.role || (x.category === n.category && x.tags.some((tg) => n.tags.includes(tg))));
    if (!dup) needs.push(n);
  };
  // Pinned peripherals become needs directly.
  for (const id of pinned) {
    const p = mustPart(id);
    if (["mcu", "battery", "power-source", "charger", "regulator"].includes(p.category)) continue;
    const qty = qtyNear(t, [p.tags[0], ...p.name.toLowerCase().split(/[ (]/).slice(0, 1)]) ?? 1;
    needs.push({ role: roleFor(p), category: p.category, tags: p.tags.slice(0, 2), qty, partId: id });
  }
  for (const f of FEATURES) {
    if (!f.re.test(rest)) continue;
    const qtyFromText = qtyNear(rest, [f.need.tags[0].replace("-", " "), f.need.role.split(" ")[0].toLowerCase()]);
    add({ ...f.need, qty: qtyFromText ?? f.qty?.(t) ?? 1 });
  }
  if (wireless.includes("lora")) add({ role: "LoRa radio", category: "comms", tags: ["lora"], qty: 1 });
  if (wireless.includes("gsm")) add({ role: "Cellular (SMS)", category: "comms", tags: ["gsm"], qty: 1 });

  return { text, needs, pinned, wireless, power, volts, mcuPref: pinned.find((id) => mustPart(id).category === "mcu"), traits };
}

function roleFor(p: Part): string {
  const byCat: Partial<Record<Category, string>> = { sensor: "Sensor", display: "Display", comms: "Radio", storage: "Storage", actuator: "Actuator", "motor-driver": "Driver", input: "Input", "level-shifter": "Level shifter", "io-expander": "Expander" };
  return `${byCat[p.category] ?? p.category}: ${p.name.split(" (")[0]}`;
}

function chooseMcu(req: Requirements): Part {
  if (req.mcuPref) return mustPart(req.mcuPref);
  const w = req.wireless;
  const tiny = req.traits.includes("tiny");
  if (req.traits.includes("ml")) return mustPart("esp32-s3-devkitc");
  if (w.includes("wifi")) return mustPart(tiny ? "xiao-esp32c3" : req.needs.length > 5 ? "esp32-s3-devkitc" : "esp32-devkitc");
  if (w.includes("ble")) return mustPart(tiny || req.traits.includes("low-power") ? "feather-nrf52840" : "esp32-devkitc");
  if (req.traits.includes("beginner") || req.volts.includes(5)) return mustPart("arduino-nano");
  if (tiny && req.power === "battery") return mustPart("xiao-esp32c3");
  return mustPart("rpi-pico");
}

function pickForNeed(need: Need, mcu: Part, req: Requirements): Part | undefined {
  if (need.partId) return getPart(need.partId);
  const lv = mcu.mcu!.logicV;
  // Map broad tags to the role's natural first choice.
  const prefer: Record<string, string> = {
    wheel: req.power === "battery" && !req.volts.some((v) => v > 6) ? "tt-motor" : "tt-motor", nema17: "nema17-17hs4401", pump: "pump-5v",
    "load-cell": "hx711", soil: "soil-capacitive", line: "tcrt5000-module", oled: lv < 4 ? "ssd1306-096" : "lcd1602-i2c",
  };
  for (const t of need.tags) if (prefer[t]) return mustPart(prefer[t]);
  const hits = searchParts({ category: need.category, tags: need.tags, logicV: lv, supplyV: lv, limit: 5, text: req.traits.includes("cheap") ? "low-cost" : undefined });
  const ok = hits.filter((h) => h.part.tags.some((t) => need.tags.includes(t)));
  return (ok[0] ?? hits[0])?.part;
}

/** Choose a power topology and return the root + how the MCU is fed. */
function planPower(req: Requirements, mcu: Part, needsParts: Part[]): { items: BuildItem[]; mcuPower?: string; mcuRail?: number | "in"; root?: string } {
  const motors = needsParts.filter((p) => p.motor && p.motor.kind !== "servo");
  const steppers = motors.some((p) => p.motor!.kind === "stepper-bipolar");
  const servos = needsParts.filter((p) => p.motor?.kind === "servo");
  const accepts = (v: number) => mcu.supply.some((s) => v >= s.min && v <= s.max);
  const items: BuildItem[] = [];
  const asked = req.volts.find((v) => v >= 6);

  let power = req.power;
  if (power === "usb" && (steppers || motors.length)) power = steppers ? "wall" : "battery";
  if (power === "usb" && servos.length) {
    items.push({ key: "psu", partId: "usb-5v-3a", qty: 1, role: "Power supply", why: "Servos need more current than a USB port gives." });
    return { items, mcuPower: "psu", root: "psu" };
  }
  if (power === "usb") return { items };

  if (power === "wall") {
    const id = steppers ? (asked && asked > 12 ? "psu-24v-5a" : "psu-12v-2a") : asked && asked <= 6 ? "usb-5v-3a" : asked && asked > 12 ? "psu-24v-5a" : "psu-12v-2a";
    items.push({ key: "psu", partId: id, qty: 1, role: "Power supply" });
    const v = mustPart(id).sourceV as number;
    if (accepts(v)) return { items, mcuPower: "psu", root: "psu" };
    items.push({ key: "buck-5v", partId: "mp1584", qty: 1, role: "5 V logic rail", power: "psu", setV: 5, why: `Steps ${v} V down for the controller and 5 V parts.` });
    return { items, mcuPower: "buck-5v", root: "psu" };
  }

  if (power === "solar") {
    items.push({ key: "panel", partId: "solar-6v-2w", qty: 1, role: "Solar panel" });
    items.push({ key: "battery", partId: "cell-18650", qty: 1, role: "Storage cell" });
    items.push({ key: "charger", partId: "cn3791-solar", qty: 1, role: "Solar charger", power: "battery" });
    return feedFromCell(items, mcu, "charger");
  }

  // Battery.
  const bigLoads = motors.length > 0 || servos.length > 0 || (asked && asked > 5);
  if (bigLoads) {
    const pack = asked && asked >= 10 ? "lipo-3s-2200" : "pack-2s-18650";
    items.push({ key: "battery", partId: pack, qty: 1, role: "Battery pack" });
    const v = mustPart(pack).sourceV as { min: number; max: number };
    if (mcu.supply.some((s) => v.min >= s.min && v.max <= s.max)) return { items, mcuPower: "battery", root: "battery" };
    items.push({ key: "buck-5v", partId: "mp1584", qty: 1, role: "5 V logic rail", power: "battery", setV: 5, why: "Regulates the pack down for the controller." });
    return { items, mcuPower: "buck-5v", root: "battery" };
  }
  if (mcu.charges && (req.traits.includes("tiny") || mcu.supply.some((s) => s.label.includes("BAT") || s.label.includes("LiPo")))) {
    items.push({ key: "battery", partId: "lipo-1000", qty: 1, role: "Battery" });
    return { items, mcuPower: "battery", root: "battery" };
  }
  items.push({ key: "battery", partId: "cell-18650", qty: 1, role: "Battery" });
  items.push({ key: "charger", partId: "tp4056-protected", qty: 1, role: "Charger + protection", power: "battery" });
  return feedFromCell(items, mcu, "charger");
}

function feedFromCell(items: BuildItem[], mcu: Part, from: string) {
  const takes = (v: number) => mcu.supply.some((s) => v >= s.min && v <= s.max);
  if (mcu.supply.some((s) => 3.0 >= s.min && 4.2 <= s.max)) return { items, mcuPower: from, root: "battery" };
  if (takes(3.3) && mcu.mcu!.logicV < 4) {
    items.push({ key: "reg-3v3", partId: "pololu-s7v8f3", qty: 1, role: "3.3 V rail", power: from, why: "Holds 3.3 V across the cell's whole 3.0–4.2 V discharge curve." });
    return { items, mcuPower: "reg-3v3", root: "battery" };
  }
  items.push({ key: "reg-5v", partId: "pololu-s9v11f5", qty: 1, role: "5 V rail", power: from, why: "Boosts the cell to a steady 5 V." });
  return { items, mcuPower: "reg-5v", root: "battery" };
}

/** Best rail for a peripheral: MCU logic-level rail first (no level shifting), then any rail in range. */
function assignRail(build: Build, mcuKey: string, p: Part): Pick<BuildItem, "power" | "rail"> {
  const a = analyze(build);
  const mcu = build.items.find((i) => i.key === mcuKey)!;
  const mp = mustPart(mcu.partId);
  const lv = mp.mcu!.logicV;
  const fits = (v: number) => p.supply.some((s) => v >= s.min - 0.01 && v <= s.max + 0.01);
  const mcuIn = a.supplyOf[mcuKey];
  const candidates: Array<{ power: string; rail?: number | "in"; lo: number; v: number }> = [];
  for (const r of mp.rails ?? []) {
    const rr = r.v === "in" ? mcuIn : { min: r.v, max: r.v };
    if (rr) candidates.push({ power: mcuKey, rail: r.v, lo: rr.min, v: rr.max });
  }
  for (const it of build.items) {
    const ip = mustPart(it.partId);
    if (ip.regulator && ip.category === "regulator") {
      const v = typeof ip.regulator.vout === "number" ? ip.regulator.vout : it.setV;
      if (v != null) candidates.push({ power: it.key, lo: v, v });
    } else if (["power-source", "charger", "battery"].includes(ip.category)) {
      const rr = ip.category === "charger" && ip.rails?.[0]?.v !== "in" ? { min: ip.rails![0].v as number, max: ip.rails![0].v as number } : a.supplyOf[it.key];
      // A charger's output is the cell; a bare cell that has a charger should be fed through it.
      if (ip.category === "battery" && build.items.some((x) => x.power === it.key && mustPart(x.partId).category === "charger")) continue;
      if (rr) candidates.push({ power: it.key, lo: rr.min, v: rr.max });
    }
  }
  const inRange = (c: { lo: number; v: number }) => fits(c.v) && fits(c.lo);
  const best = candidates.find((c) => Math.abs(c.v - lv) < 0.2 && inRange(c)) ?? candidates.find((c) => inRange(c) && c.power === mcuKey) ?? candidates.find(inRange) ?? candidates.find((c) => fits(c.v)) ?? candidates[0];
  return best ? { power: best.power, rail: best.rail } : { power: mcuKey };
}

/** Add a catalog part to an existing build with sensible wiring (rail, driver). */
export function addPart(build: Build, partId: string): Build {
  const p = mustPart(partId);
  const next: Build = { ...build, items: build.items.map((i) => ({ ...i })) };
  const key = uniqueKey(next, p.id);
  const item: BuildItem = { key, partId, qty: 1, role: roleFor(p) };
  const mcu = next.items.find((i) => mustPart(i.partId).category === "mcu");
  const root = next.items.find((i) => ["battery", "power-source"].includes(mustPart(i.partId).category));
  if (["battery", "power-source"].includes(p.category)) {
    // nothing to wire
  } else if (p.motor && p.motor.kind !== "servo") {
    item.power = root?.key;
  } else if (p.category === "mcu") {
    item.power = root?.key;
  } else if (mcu && p.supply.length) {
    Object.assign(item, assignRail(next, mcu.key, p));
  }
  next.items.push(item);
  return next;
}

export interface PlanResult {
  requirements: Requirements;
  build: Build;
  analysis: Analysis;
  steps: FixStep[];
}

export function titleFrom(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim().replace(/[.?!].*$/, "");
  const parts = clean.split(" ").slice(0, 8);
  // Don't end a title on a dangling "on an", "with a"...
  while (parts.length > 2 && /^(on|an|a|the|with|for|and|of|to|that|in|using|from|my)$/i.test(parts[parts.length - 1])) parts.pop();
  const words = parts.join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function plan(text: string): PlanResult {
  const req = parseRequirements(text);
  const mcu = chooseMcu(req);
  const chosen = req.needs.map((n) => ({ need: n, part: pickForNeed(n, mcu, req) })).filter((x): x is { need: Need; part: Part } => !!x.part);
  const powerPlan = planPower(req, mcu, chosen.map((c) => c.part));

  // Pinned power parts the user asked for by name.
  for (const id of req.pinned) {
    const p = mustPart(id);
    if (p.category === "battery" && !powerPlan.items.some((i) => mustPart(i.partId).category === "battery")) powerPlan.items.unshift({ key: "battery", partId: id, qty: 1, role: "Battery" });
  }

  let build: Build = { title: titleFrom(text), items: [...powerPlan.items] };
  build.items.push({ key: "mcu", partId: mcu.id, qty: 1, role: "Controller", power: powerPlan.mcuPower, why: mcuWhy(mcu, req) });

  for (const { need, part } of chosen) {
    const key = uniqueKey(build, part.id);
    const item: BuildItem = { key, partId: part.id, qty: need.qty, role: need.role };
    if (part.motor && part.motor.kind !== "servo") {
      // Small DC loads (pumps, 6 V motors) shouldn't see a 12 V supply: use a ~5 V rail if the build has one.
      // Modest overvoltage (6 V motors on a 2S pack) stays on the pack with a PWM cap, as builders do:
      // sharing the logic regulator would brown out the controller at stall.
      const rootV = powerPlan.root ? analyze(build).supplyOf[powerPlan.root] : null;
      const tooHot = part.motor.kind === "dc" && rootV && rootV.max > part.motor.ratedV.max * 1.5;
      const lowRail = tooHot ? build.items.find((i) => { const ip = mustPart(i.partId); const v = ip.regulator ? (typeof ip.regulator.vout === "number" ? ip.regulator.vout : i.setV) : undefined; return v != null && v >= part.motor!.ratedV.min && v <= part.motor!.ratedV.max; }) : undefined;
      const feed = lowRail?.key ?? powerPlan.root;
      item.power = feed;
      const supply = feed ? analyze(build).supplyOf[feed] : null;
      const drv = pickDriver(part, supply, need.qty);
      if (drv) {
        const dk = uniqueKey(build, drv.id);
        const perBoard = drv.driver!.channels;
        const needCh = (part.motor.kind === "stepper-bipolar" ? 2 : part.motor.kind === "stepper-unipolar" ? 4 : 1) * need.qty;
        build.items.push({ key: dk, partId: drv.id, qty: Math.max(1, Math.ceil(needCh / perBoard)), role: "Motor driver", power: feed, why: `Drives ${need.qty}× ${part.name}.` });
        item.via = dk;
        item.power = dk;
      }
    } else if (part.motor?.kind === "servo") {
      const servoRail = servoSupply(build, powerPlan.root, part, need.qty);
      if (servoRail.add) build.items.push(servoRail.add);
      item.power = servoRail.power;
    } else if (part.supply.length > 0) {
      Object.assign(item, assignRail(build, "mcu", part));
    }
    build.items.push(item);
  }

  const fixed = autoFix(build);
  build = fixed.build;
  build.summary = summarize(req, build);
  return { requirements: req, build, analysis: fixed.analysis, steps: fixed.steps };
}

function servoSupply(build: Build, root: string | undefined, servo: Part, qty: number): { power?: string; add?: BuildItem } {
  if (!root) return { power: "mcu", };
  const rootPart = mustPart(build.items.find((i) => i.key === root)!.partId);
  const v = rootPart.sourceV;
  const rng = v == null ? null : typeof v === "number" ? { min: v, max: v } : v;
  if (rng && rng.min >= servo.motor!.ratedV.min && rng.max <= servo.motor!.ratedV.max) return { power: root };
  const existing = build.items.find((i) => i.key === "servo-rail");
  if (existing) return { power: existing.key };
  const stall = servo.motor!.stallA * 1000 * qty;
  const reg = stall > 1800 ? "xl4015" : "mp1584";
  return { power: "servo-rail", add: { key: "servo-rail", partId: reg, qty: 1, role: "Servo rail", power: root, setV: 5.5, why: `Dedicated 5.5 V rail sized for ${qty}× ${servo.name} stall current.` } };
}

function mcuWhy(mcu: Part, req: Requirements): string {
  const bits: string[] = [];
  if (req.mcuPref) bits.push("you asked for it");
  if (mcu.mcu!.wireless.length) bits.push(`built-in ${mcu.mcu!.wireless.join(" + ").replace("bt-classic", "Bluetooth Classic")}`);
  if (mcu.mcu!.logicV >= 5) bits.push("5 V logic matches classic modules");
  if (mcu.tags.includes("tiny")) bits.push("tiny footprint");
  if (mcu.charges) bits.push("charges its own battery");
  return bits.length ? `Chosen for: ${bits.join(", ")}.` : "Cheap, capable and well supported.";
}

function summarize(req: Requirements, build: Build): string {
  const mcu = build.items.find((i) => mustPart(i.partId).category === "mcu");
  const n = build.items.length;
  const p = mcu ? mustPart(mcu.partId).name : "no controller";
  const pw = { usb: "USB-powered", battery: "battery-powered", wall: "wall-powered", solar: "solar-charged" }[req.power];
  return `${n} parts around a ${p}, ${pw}.`;
}

export { CATALOG };
