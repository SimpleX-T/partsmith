import { describe, expect, it } from "vitest";
import { mustPart, parseRequirements, plan } from "@/core";

const partIds = (text: string) => plan(text).build.items.map((i) => i.partId);
const cat = (id: string) => mustPart(id).category;

describe("requirement parsing", () => {
  it("pulls volts, wireless, power and named parts", () => {
    const r = parseRequirements("Battery-powered ESP32 weather node with a BME280 that posts to MQTT over WiFi, 3.3V sensors");
    expect(r.mcuPref).toBe("esp32-devkitc");
    expect(r.pinned).toContain("bme280-adafruit");
    expect(r.wireless).toContain("wifi");
    expect(r.power).toBe("battery");
    expect(r.volts).toContain(3.3);
  });

  it("prefers the most specific alias", () => {
    expect(parseRequirements("esp32-s3 camera").mcuPref).toBe("esp32-s3-devkitc");
    expect(parseRequirements("pico w thermostat").mcuPref).toBe("rpi-pico-w");
  });
});

// Each prompt must come back as a complete build with zero errors.
const PROMPTS = [
  "WiFi weather station with temperature, humidity and pressure, a small OLED screen, battery powered",
  "Robot car with 4 wheels and obstacle avoidance",
  "12V CNC plotter",
  "Arduino Nano with an HC-SR04 and a 16x2 LCD for a parking sensor",
  "ESP32 with HC-SR04 distance sensor",
  "Automatic plant watering system that sends me alerts over wifi",
  "Wearable heart rate monitor with bluetooth",
  "Solar powered LoRa soil moisture sensor for my farm",
  "GPS tracker that sends SMS",
  "Pan-tilt camera mount with servos",
  "Data logger for CO2 and temperature with timestamps on an SD card",
  "RGB LED strip mood light controlled from my phone",
];

describe("planner end-to-end", () => {
  for (const text of PROMPTS) {
    it(`builds cleanly: "${text}"`, () => {
      const r = plan(text);
      const errs = r.analysis.issues.filter((i) => i.severity === "error");
      expect(errs.map((e) => `${e.code}: ${e.title}`)).toEqual([]);
      expect(r.build.items.some((i) => cat(i.partId) === "mcu")).toBe(true);
      expect(r.build.items.length).toBeGreaterThanOrEqual(2);
    });
  }

  it("weather station: ESP32 + sensor + display + battery chain", () => {
    const ids = partIds(PROMPTS[0]);
    expect(ids.some((i) => mustPart(i).mcu?.wireless.includes("wifi"))).toBe(true);
    expect(ids.some((i) => mustPart(i).tags.includes("temperature"))).toBe(true);
    expect(ids.some((i) => cat(i) === "display")).toBe(true);
    expect(ids.some((i) => cat(i) === "battery")).toBe(true);
  });

  it("robot car: 4 motors, enough driver channels, a distance sensor", () => {
    const r = plan(PROMPTS[1]);
    const motors = r.build.items.find((i) => mustPart(i.partId).motor?.kind === "dc")!;
    expect(motors.qty).toBe(4);
    const drv = r.build.items.find((i) => i.key === motors.via)!;
    expect(mustPart(drv.partId).driver!.channels * drv.qty).toBeGreaterThanOrEqual(4);
    expect(r.build.items.some((i) => mustPart(i.partId).tags.includes("distance"))).toBe(true);
  });

  it("CNC: steppers on a 12 V supply with stepper drivers", () => {
    const r = plan(PROMPTS[2]);
    const psu = r.build.items.map((i) => mustPart(i.partId)).find((p) => p.category === "power-source")!;
    expect(psu.sourceV).toBe(12); // the user asked for 12 V
    expect(r.analysis.issues.find((i) => i.code === "OVERCURRENT")).toBeUndefined();
    const steppers = r.build.items.find((i) => i.partId === "nema17-17hs4401")!;
    expect(steppers.qty).toBe(3);
    expect(mustPart(r.build.items.find((i) => i.key === steppers.via)!.partId).driver!.drives).toContain("stepper-bipolar");
  });

  it("plant waterer on 12 V: real soil sensor, pump kept off the 12 V rail", () => {
    const r = plan("ESP32 plant waterer with a soil sensor and a 5V pump, runs off a 12V adapter");
    expect(r.build.items.some((i) => i.partId === "soil-capacitive")).toBe(true);
    expect(r.build.items.some((i) => i.partId === "ds18b20-probe")).toBe(false);
    const pump = r.build.items.find((i) => i.partId === "pump-5v")!;
    expect(r.analysis.supplyOf[pump.key]!.max).toBeLessThanOrEqual(6);
    expect(r.analysis.issues.filter((i) => i.severity !== "info")).toEqual([]);
  });

  it("respects named parts", () => {
    const ids = partIds(PROMPTS[3]);
    expect(ids).toEqual(expect.arrayContaining(["arduino-nano", "hc-sr04", "lcd1602-i2c"]));
  });
});

describe("line followers", () => {
  const ids = (t: string) => plan(t).build.items;
  it("adds three line sensors by default", () => {
    const it = ids("Arduino Nano line-following robot with 2 TT motors, running on a 2S LiPo").find((i) => i.partId === "tcrt5000-module");
    expect(it?.qty).toBe(3);
  });
  it("respects a stated sensor count", () => {
    expect(ids("line follower with 5 IR sensors and an Uno").find((i) => i.partId === "tcrt5000-module")?.qty).toBe(5);
  });
  it("uses a named QTR array instead of single sensors", () => {
    const items = ids("fast line follower robot with a QTR-8A array and a Pico");
    expect(items.some((i) => i.partId === "qtr-8a")).toBe(true);
    expect(items.some((i) => i.partId === "tcrt5000-module")).toBe(false);
  });
  it("comes out clean", () => {
    const r = plan("Arduino Nano line-following robot with 2 TT motors, running on a 2S LiPo");
    expect(r.analysis.issues.filter((i) => i.severity === "error")).toEqual([]);
  });
});

describe("motors on a 2S pack", () => {
  it("keeps the motor driver on the pack so stall current can't brown out the logic rail", () => {
    const r = plan("Arduino Nano line-following robot with 2 TT motors, running on a 2S LiPo");
    expect(r.analysis.issues.some((i) => i.code === "OVERCURRENT" || /overload/i.test(i.title))).toBe(false);
    expect(r.analysis.issues.filter((i) => i.severity === "error")).toEqual([]);
  });
});
