// demoHidesSource: the public demo names only open sources; outside demo mode
// every broker keeps its name.
import { describe, expect, it } from "vitest";
import { setDemoMode } from "./demoMode";
import { demoHidesSource } from "./trading";

describe("demoHidesSource", () => {
  it("hides only unnamed sources, and only in demo mode", () => {
    expect(demoHidesSource("yfinance")).toBe(false);
    setDemoMode();
    expect(demoHidesSource("yfinance")).toBe(true);
    expect(demoHidesSource("capital")).toBe(true);
    expect(demoHidesSource("mt5-self")).toBe(true);
    expect(demoHidesSource("dukascopy")).toBe(false);
    expect(demoHidesSource("nobitex")).toBe(false);
  });
});
