# Partsmith

PCPartPicker for electronics. Describe a project ("battery-powered WiFi weather station with an OLED"), name any parts or voltages you already have, and Partsmith assembles a parts list that actually works together electrically.

## How it works

```
your sentence ──► requirements ──► draft build ──► compatibility engine ──► fixes ──► final build
                  (parser or AI)    (planner)        (src/core/analyze.ts)    (auto-applied)
```

The **compatibility engine** is the core. For every build it checks:

| Check | Example it catches |
|---|---|
| Supply voltage per part, through the whole power tree | 5 V into a 3.3 V-only LoRa radio |
| Regulator headroom, direction and dropout | AMS1117 can't make 3.3 V from a LiPo; boost converter asked to step down |
| Linear regulator heat | AMS1117 dropping 12 V → 3.3 V at 300 mA = 2.6 W |
| Current budget per rail, incl. motor stall and stepper I²R | 3 WS2812 strips on a USB port; 3× NEMA 17 on a 2 A brick |
| Logic levels (both directions) and input thresholds | HC-SR04's 5 V ECHO into an ESP32; 3.3 V data into WS2812 |
| ADC input range | ACS712's 5 V output into a 3.1 V ESP32 ADC |
| I²C address allocation (backtracking solver) | Two fixed-address VL53L0X; re-straps MPU-6050 to 0x69 next to a DS3231 |
| GPIO / UART / ADC budget | Too many pins for the board |
| Motor ↔ driver type, channels, current, voltage drop | Motor on a bare GPIO; L298N's 2 V drop on 4×AA |
| Battery charging and protection, battery life | Bare 18650 with no protected charger |

Every issue carries a machine-applicable **fix** (swap a part, add a regulator or level shifter, rewire a rail). The planner, the AI agent and the UI's one-click fix button all use the same fixes.

## Develop

```sh
pnpm install
pnpm test        # engine + planner suite
pnpm dev         # UI at http://localhost:3000
```

The AI planner runs on Hugging Face Inference Providers: put `HF_TOKEN=hf_...` in `.env.local` (optionally `HF_MODEL`, default `zai-org/GLM-5.3`, falling back to DeepSeek-V4.1-Flash and gpt-oss-120b). Without a token, the deterministic planner runs.

Catalog prices are single-unit estimates in USD. Live distributor pricing is used when `DIGIKEY_CLIENT_ID`/`DIGIKEY_CLIENT_SECRET` or `MOUSER_API_KEY` are set.
