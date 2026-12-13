import { describe, expect, it } from "vitest";
import { analyze, applyFix, autoFix, alternativesFor, CATALOG, type Build } from "@/core";

const codes = (b: Build) => analyze(b).issues.map((i) => `${i.severity}:${i.code}`);
const errors = (b: Build) => analyze(b).issues.filter((i) => i.severity === "error");

describe("catalog integrity", () => {
  it("has unique ids and coherent specs", () => {
    const ids = new Set<string>();
    for (const p of CATALOG) {
      expect(ids.has(p.id), p.id).toBe(false);
      ids.add(p.id);
      if (p.category === "mcu") expect(p.mcu, p.id).toBeDefined();
      if (p.category === "regulator") expect(p.regulator && p.rails?.length, p.id).toBeTruthy();
      if (p.category === "battery") expect(p.battery && p.sourceV, p.id).toBeTruthy();
      for (const d of p.i2c ?? []) for (const a of d.addresses) expect(a >= 0x08 && a <= 0x77, `${p.id} ${a}`).toBe(true);
      for (const s of p.supply) expect(s.min <= s.max, p.id).toBe(true);
    }
    expect(CATALOG.length).toBeGreaterThan(80);
  });
});

describe("logic levels", () => {
  it("flags HC-SR04's 5 V ECHO into an ESP32 and fixes it with a 3.3 V twin", () => {
    const b: Build = { title: "t", items: [
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c" },
      { key: "us", partId: "hc-sr04", qty: 1, role: "d", power: "mcu", rail: "in" },
    ] };
    const iss = analyze(b).issues.find((i) => i.code === "LOGIC_OVERVOLT_MCU")!;
    expect(iss.severity).toBe("error");
    expect(iss.fix).toMatchObject({ kind: "swap", partId: "rcwl-1601" });
    const fixed = applyFix(b, iss.fix!);
    // RCWL on the 5 V rail would still be 5 V logic; autoFix then moves it to 3.3 V.
    expect(errors(autoFix(fixed).build)).toHaveLength(0);
  });

  it("moves a VCC-logic breakout onto the MCU's 3.3 V rail instead of adding a shifter", () => {
    const b: Build = { title: "t", items: [
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c" },
      { key: "bme", partId: "bme280-adafruit", qty: 1, role: "s", power: "mcu", rail: "in" },
    ] };
    const iss = analyze(b).issues.find((i) => i.code === "LOGIC_OVERVOLT_MCU")!;
    expect(iss.fix).toMatchObject({ kind: "patch", patch: { power: "mcu", rail: 3.3 } });
    expect(analyze(applyFix(b, iss.fix!)).ok).toBe(true);
  });

  it("warns that a 3.3 V MCU can't reliably drive WS2812 data and offers a 74AHCT125", () => {
    const b: Build = { title: "t", items: [
      { key: "psu", partId: "usb-5v-3a", qty: 1, role: "p" },
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c", power: "psu" },
      { key: "led", partId: "ws2812b-strip", qty: 2, role: "l", power: "psu" },
    ] };
    const iss = analyze(b).issues.find((i) => i.code === "LOGIC_VIH")!;
    expect(iss.severity).toBe("warning");
    expect(iss.fix?.kind === "add" && iss.fix.item.partId).toBe("74ahct125");
  });

  it("errors when a 5 V Nano talks SPI to a 3.3 V-only LoRa radio", () => {
    const b: Build = { title: "t", items: [
      { key: "mcu", partId: "arduino-nano", qty: 1, role: "c" },
      { key: "lora", partId: "rfm95w", qty: 1, role: "r", power: "mcu", rail: 3.3 },
    ] };
    const c = codes(b);
    expect(c).toContain("error:LOGIC_OVERVOLT_PART");
    // The Nano's 3.3 V pin (USB chip, 50 mA) can't feed a 120 mA TX burst either.
    expect(c.some((x) => x.endsWith("OVERCURRENT"))).toBe(true);
  });
});

describe("power", () => {
  it("catches 5 V into a 3.3 V-max radio", () => {
    const b: Build = { title: "t", items: [
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c" },
      { key: "lora", partId: "rfm95w", qty: 1, role: "r", power: "mcu", rail: "in" },
    ] };
    const iss = analyze(b).issues.find((i) => i.code === "OVERVOLTAGE")!;
    expect(iss.severity).toBe("error");
    expect(iss.fix?.kind).toBe("add");
  });

  it("knows an AMS1117 can't make 3.3 V from a LiPo and suggests a buck-boost", () => {
    const b: Build = { title: "t", items: [
      { key: "bat", partId: "lipo-1000", qty: 1, role: "b" },
      { key: "reg", partId: "ams1117-33", qty: 1, role: "r", power: "bat" },
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c", power: "reg" },
    ] };
    const a = analyze(b);
    const headroom = a.issues.find((i) => i.code === "REG_HEADROOM" || i.code === "UNDERVOLTAGE");
    expect(headroom?.severity).toBe("error");
    const fixed = autoFix(b).build;
    expect(fixed.items.find((i) => i.key === "reg")!.partId).toBe("pololu-s7v8f3");
  });

  it("computes LDO heat: AMS1117 from 12 V at ~300 mA is a fire hazard", () => {
    const b: Build = { title: "t", items: [
      { key: "psu", partId: "psu-12v-2a", qty: 1, role: "p" },
      { key: "reg", partId: "ams1117-33", qty: 1, role: "r", power: "psu" },
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c", power: "reg" },
      { key: "tft", partId: "ili9341-28", qty: 1, role: "d", power: "reg" },
      { key: "gps", partId: "neo6m-gps", qty: 1, role: "g", power: "reg" },
    ] };
    const t = analyze(b).issues.find((i) => i.code === "THERMAL")!;
    expect(t).toBeDefined();
    expect(t.fix).toMatchObject({ kind: "patch", patch: { partId: "mp1584", setV: 3.3 } });
    expect(autoFix(b).analysis.issues.find((i) => i.code === "THERMAL")).toBeUndefined();
  });

  it("rejects a boost converter asked to step down", () => {
    const b: Build = { title: "t", items: [
      { key: "bat", partId: "pack-2s-18650", qty: 1, role: "b" },
      { key: "boost", partId: "mt3608", qty: 1, role: "r", power: "bat", setV: 5 },
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c", power: "boost" },
    ] };
    expect(codes(b)).toContain("error:BOOST_DIRECTION");
  });

  it("flags an adjustable regulator with no output voltage set", () => {
    const b: Build = { title: "t", items: [
      { key: "psu", partId: "psu-12v-2a", qty: 1, role: "p" },
      { key: "buck", partId: "lm2596", qty: 1, role: "r", power: "psu" },
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c", power: "buck" },
    ] };
    expect(codes(b)).toContain("error:RAIL_UNSET");
  });

  it("budgets current: three WS2812 strips overload a USB port", () => {
    const b: Build = { title: "t", items: [
      { key: "mcu", partId: "arduino-nano", qty: 1, role: "c" },
      { key: "led", partId: "ws2812b-strip", qty: 3, role: "l", power: "mcu", rail: "in" },
    ] };
    const a = analyze(b);
    expect(a.issues.some((i) => i.code === "OVERCURRENT")).toBe(true);
    const usbRail = a.rails.find((r) => r.consumers.includes("led"))!;
    expect(usbRail.loadMaxmA).toBeGreaterThanOrEqual(1800);
  });

  it("estimates battery life from typical draw", () => {
    const b: Build = { title: "t", items: [
      { key: "bat", partId: "cell-18650", qty: 1, role: "b" },
      { key: "chg", partId: "tp4056-protected", qty: 1, role: "c", power: "bat" },
      { key: "reg", partId: "pololu-s7v8f3", qty: 1, role: "r", power: "chg" },
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c", power: "reg", rail: undefined },
    ] };
    const a = analyze(b);
    expect(a.ok).toBe(true);
    expect(a.batteryHours).toBeGreaterThan(20);
    expect(a.batteryHours).toBeLessThan(40);
  });

  it("suggests a protected charger for a bare Li-ion cell", () => {
    const b: Build = { title: "t", items: [
      { key: "bat", partId: "cell-18650", qty: 1, role: "b" },
      { key: "reg", partId: "pololu-s7v8f3", qty: 1, role: "r", power: "bat" },
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c", power: "reg" },
    ] };
    const iss = analyze(b).issues.find((i) => i.code === "NO_CHARGER")!;
    const fixed = applyFix(b, iss.fix!);
    expect(fixed.items.find((i) => i.key === "reg")!.power).toBe("tp4056-protected");
  });
});

describe("I2C bus", () => {
  it("re-addresses MPU-6050 to 0x69 next to a DS3231 at 0x68", () => {
    const b: Build = { title: "t", items: [
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c" },
      { key: "rtc", partId: "ds3231-zs042", qty: 1, role: "r", power: "mcu", rail: 3.3 },
      { key: "imu", partId: "mpu6050-gy521", qty: 1, role: "i", power: "mcu", rail: 3.3 },
      { key: "hr", partId: "max30102", qty: 1, role: "h", power: "mcu", rail: 3.3 },
    ] };
    const a = analyze(b);
    expect(a.ok).toBe(true);
    const at = (d: string) => a.i2cMap.find((m) => m.device === d)!.address;
    expect(at("DS3231")).toBe(0x68);
    expect(at("MPU-6050")).toBe(0x69);
    expect(at("MAX30102")).toBe(0x57);
    expect(at("AT24C32")).not.toBe(0x57);
  });

  it("detects two fixed-address VL53L0X and resolves with a TCA9548A", () => {
    const b: Build = { title: "t", items: [
      { key: "mcu", partId: "rpi-pico", qty: 1, role: "c" },
      { key: "tof", partId: "vl53l0x-adafruit", qty: 2, role: "d", power: "mcu", rail: 3.3 },
    ] };
    const iss = analyze(b).issues.find((i) => i.code === "I2C_CONFLICT")!;
    expect(iss.fix?.kind === "add" && iss.fix.item.partId).toBe("tca9548a");
    expect(analyze(applyFix(b, iss.fix!)).ok).toBe(true);
  });
});

describe("motors", () => {
  it("refuses a motor on a bare GPIO and adds a driver", () => {
    const b: Build = { title: "t", items: [
      { key: "bat", partId: "pack-2s-18650", qty: 1, role: "b" },
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c" },
      { key: "m", partId: "tt-motor", qty: 2, role: "m", power: "bat" },
    ] };
    expect(codes(b)).toContain("error:MOTOR_NO_DRIVER");
    const r = autoFix(b);
    const drv = r.build.items.find((i) => i.role === "Motor driver")!;
    expect(["tb6612fng", "drv8833", "l298n"]).toContain(drv.partId);
    expect(r.analysis.issues.filter((i) => i.severity === "error" && i.code.startsWith("MOTOR"))).toHaveLength(0);
  });

  it("accounts for the L298N's 2 V drop on 4×AA", () => {
    const b: Build = { title: "t", items: [
      { key: "bat", partId: "aa-4x", qty: 1, role: "b" },
      { key: "mcu", partId: "arduino-nano", qty: 1, role: "c" },
      { key: "drv", partId: "l298n", qty: 1, role: "d", power: "bat" },
      { key: "m", partId: "tt-motor", qty: 2, role: "m", power: "drv", via: "drv" },
    ] };
    const iss = analyze(b).issues.find((i) => i.code === "MOTOR_UNDERVOLT")!;
    expect(iss).toBeDefined();
    expect(iss.fix?.kind).toBe("swap");
  });

  it("counts driver channels: four DC motors need two dual drivers", () => {
    const b: Build = { title: "t", items: [
      { key: "bat", partId: "pack-2s-18650", qty: 1, role: "b" },
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c" },
      { key: "drv", partId: "tb6612fng", qty: 1, role: "d", power: "bat" },
      { key: "m", partId: "tt-motor", qty: 4, role: "m", power: "drv", via: "drv" },
    ] };
    const iss = analyze(b).issues.find((i) => i.code === "DRIVER_CHANNELS")!;
    expect(iss.fix).toMatchObject({ kind: "patch", patch: { qty: 2 } });
  });

  it("warns when a NEMA 17's 1.7 A exceeds a DRV8825's 1.5 A rating", () => {
    const b: Build = { title: "t", items: [
      { key: "psu", partId: "psu-12v-2a", qty: 1, role: "p" },
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c" },
      { key: "drv", partId: "drv8825", qty: 1, role: "d", power: "psu" },
      { key: "m", partId: "nema17-17hs4401", qty: 1, role: "m", power: "drv", via: "drv" },
    ] };
    expect(codes(b).some((c) => c.includes("DRIVER_STALL") || c.includes("DRIVER_CURRENT"))).toBe(true);
  });
});

describe("alternatives", () => {
  it("ranks a drop-in 3.3 V ultrasonic first for an ESP32 build", () => {
    const b: Build = { title: "t", items: [
      { key: "mcu", partId: "esp32-devkitc", qty: 1, role: "c" },
      { key: "us", partId: "hc-sr04", qty: 1, role: "d", power: "mcu", rail: 3.3 },
    ] };
    const alts = alternativesFor(b, "us");
    expect(alts[0].part.id).toBe("rcwl-1601");
    expect(alts[0].errors).toBe(0);
  });
});

import { currencyForCountry, formatMoney } from "@/core";
describe("currency", () => {
  it("maps countries to currencies, defaulting to USD", () => {
    expect(currencyForCountry("NG")).toBe("NGN");
    expect(currencyForCountry("de")).toBe("EUR");
    expect(currencyForCountry("GB")).toBe("GBP");
    expect(currencyForCountry("ZZ")).toBe("USD");
    expect(currencyForCountry(null)).toBe("USD");
  });
  it("formats converted prices with the local symbol, whole units for large values", () => {
    expect(formatMoney(14.95, "NGN", 1386.9, "en-NG")).toBe("₦20,734");
    expect(formatMoney(14.95, "EUR", 0.93, "en-US")).toBe("€13.90");
    expect(formatMoney(14.95, "NGN", undefined, "en-US")).toBe("$14.95");
  });
});

import { sameListing } from "@/server/pricing";
describe("distributor matching", () => {
  it("requires the same maker, and exact match for short MPNs", () => {
    const pololu = CATALOG.find((p) => p.id === "pololu-s7v8f3")!;
    expect(sameListing(pololu, "2122", "Pololu Corporation")).toBe(true);
    expect(sameListing(pololu, "2122", "TE Connectivity")).toBe(false);
    expect(sameListing(pololu, "21220", "Pololu Corporation")).toBe(false);
    const reg = CATALOG.find((p) => p.id === "lm7805")!;
    expect(sameListing(reg, "L7805CV-DG", "STMicroelectronics")).toBe(true);
  });
});
