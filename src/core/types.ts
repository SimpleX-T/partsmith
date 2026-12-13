// Partsmith core contract. Everything (catalog, search, compatibility engine,
// planner, AI agent, UI) speaks these types. Units: volts, milliamps, USD.

export type Category =
  | "mcu"
  | "sensor"
  | "display"
  | "comms"
  | "storage"
  | "motor-driver"
  | "actuator"
  | "regulator"
  | "power-source"
  | "battery"
  | "charger"
  | "level-shifter"
  | "input"
  | "io-expander";

export type Iface = "i2c" | "spi" | "uart" | "gpio" | "pwm" | "analog" | "onewire" | "i2s" | "usb";

export interface Range {
  min: number;
  max: number;
}

/** One way to feed a part, e.g. an Arduino's VIN pin vs its 5V pin. */
export interface SupplyInput extends Range {
  label: string;
}

/** A rail a part can hand to others. `v: "in"` means it passes its own input through. */
export interface RailSpec {
  v: number | "in";
  maxmA: number;
  label: string;
}

export interface I2cDevice {
  name: string;
  /** Every address the device can be strapped to; first is the default. */
  addresses: number[];
}

export interface RegulatorSpec {
  topology: "ldo" | "buck" | "boost" | "buck-boost";
  vin: Range;
  /** Fixed output, or an adjustable range (the build item chooses with setV). */
  vout: number | Range;
  maxmA: number;
  dropout?: number;
  efficiency?: number;
  /** Heat the package can shed without a heatsink, in watts (linear regulators). */
  maxDissipationW?: number;
  quiescentmA?: number;
}

export interface McuSpec {
  logicV: number;
  fiveVTolerant: boolean;
  gpio: number;
  i2cBuses: number;
  spiBuses: number;
  /** Hardware UARTs free for peripherals (USB console excluded). */
  uarts: number;
  adcChannels: number;
  adcMaxV: number;
  wireless: Array<"wifi" | "ble" | "bt-classic">;
}

export type MotorKind = "dc" | "servo" | "stepper-bipolar" | "stepper-unipolar";

export interface MotorSpec {
  kind: MotorKind;
  ratedV: Range;
  /** DC/servo: running current. Steppers: rated phase current. */
  runA: number;
  stallA: number;
  /** Stepper coil resistance; lets the engine compute real supply current under a chopper driver. */
  phaseOhm?: number;
}

export interface DriverSpec {
  drives: MotorKind[];
  /** DC channels; a bipolar stepper uses 2, a unipolar stepper uses 4. */
  channels: number;
  maxA: number;
  peakA: number;
  vm: Range;
  /** Voltage lost across the driver (big for L298N's bipolar transistors). */
  dropV: number;
  /** Lowest logic HIGH the inputs accept. */
  vih: number;
}

export interface BatterySpec {
  chemistry: "li-ion" | "lipo" | "alkaline" | "nimh" | "lead-acid";
  cells: number;
  nominalV: number;
  capacitymAh: number;
  rechargeable: boolean;
}

export interface ShifterSpec {
  channels: number;
  bidirectional: boolean;
  i2cSafe: boolean;
  lv: Range;
  hv: Range;
}

export interface Part {
  id: string;
  name: string;
  mpn: string;
  manufacturer: string;
  category: Category;
  description: string;
  tags: string[];

  /** Ways to power this part. Sources/batteries leave this empty. */
  supply: SupplyInput[];
  /** Signal level: a fixed voltage, "vcc" (follows its supply rail), or "none" (passive / no logic). */
  logic: number | "vcc" | "none";
  /** Inputs survive 5V even when the part runs at 3.3V. */
  fiveVTolerant?: boolean;
  /** Lowest voltage the part reads as HIGH, when it matters (WS2812, MAX7219...). */
  vih?: number;
  /** "in": only receives signals (LEDs, servo PWM). "bi": also drives lines back. */
  direction?: "in" | "bi";
  /** Highest voltage on its analog output. */
  analogMaxV?: number;

  current: { typ: number; max: number };
  interfaces: Iface[];
  i2c?: I2cDevice[];
  /** Dedicated GPIOs, not counting shared I2C/SPI bus lines (count SPI CS here). */
  pins: number;

  rails?: RailSpec[];
  regulator?: RegulatorSpec;
  mcu?: McuSpec;
  motor?: MotorSpec;
  driver?: DriverSpec;
  battery?: BatterySpec;
  shifter?: ShifterSpec;
  /** Fixed-output source (wall adapter, solar panel). Adjustable sources set `sourceV` as a range. */
  sourceV?: number | Range;
  sourcemA?: number;
  /** Battery chemistries a charger handles. */
  charges?: BatterySpec["chemistry"][];

  price: number;
  /** A breakout board whose MPN names only the chip on it; distributor prices for the MPN would be the bare IC. */
  breakout?: boolean;
  datasheet?: string;
  specs: Record<string, string>;
  notes?: string[];
}

export interface BuildItem {
  /** Stable key within the build, e.g. "mcu", "temp-1". */
  key: string;
  partId: string;
  qty: number;
  role: string;
  /** Key of the item whose rail powers this one. */
  power?: string;
  /** Which of the provider's rails (by voltage, or "in"); inferred when omitted. */
  rail?: number | "in";
  /** Output voltage chosen on an adjustable regulator or source. */
  setV?: number;
  /** Signals pass through this item (level shifter, motor driver) instead of straight to the MCU. */
  via?: string;
  why?: string;
}

export interface Build {
  title: string;
  summary?: string;
  items: BuildItem[];
}

export type Severity = "error" | "warning" | "info";

export type Fix =
  | { kind: "add"; item: Omit<BuildItem, "key"> & { key?: string }; rewire?: Array<{ key: string; patch: Partial<BuildItem> }>; label: string }
  | { kind: "swap"; key: string; partId: string; label: string }
  | { kind: "patch"; key: string; patch: Partial<BuildItem>; label: string };

export interface Issue {
  id: string;
  severity: Severity;
  code: string;
  title: string;
  detail: string;
  items: string[];
  fix?: Fix;
}

export interface RailReport {
  provider: string;
  label: string;
  v: Range;
  loadTypmA: number;
  loadMaxmA: number;
  capacitymA: number;
  consumers: string[];
}

export interface Analysis {
  ok: boolean;
  issues: Issue[];
  rails: RailReport[];
  i2cMap: Array<{ item: string; device: string; address: number | null }>;
  pins: { used: number; available: number | null };
  cost: number;
  batteryHours: number | null;
  /** Resolved supply voltage per item, for display. */
  supplyOf: Record<string, Range | null>;
  /** Current drawn at each item's input, including everything it feeds (mA). */
  drawOf: Record<string, { typ: number; max: number }>;
}
