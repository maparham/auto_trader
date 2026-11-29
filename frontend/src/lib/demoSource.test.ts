// demoHidesSource: the public demo never names Yahoo Finance; other brokers,
// and every broker outside demo mode, keep their names.
import { describe, expect, it } from "vitest";
import { setDemoMode } from "./demoMode";
import { demoHidesSource } from "./trading";

describe("demoHidesSource", () => {
  it("hides only unnamed sources, and only in demo mode", () => {
    expect(demoHidesSource("yfinance")).toBe(false);
    setDemoMode();
    expect(demoHidesSource("yfinance")).toBe(true);
    expect(demoHidesSource("capital")).toBe(false);
    expect(demoHidesSource("dukascopy")).toBe(false);
  });
});
