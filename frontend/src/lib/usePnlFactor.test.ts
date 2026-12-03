// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  fetchMarketDetail: vi.fn(),
  fetchQuote: vi.fn(),
}));
vi.mock("./feed", () => ({ fetchMarketDetail: mocks.fetchMarketDetail }));
vi.mock("./trading", () => ({ fetchQuote: mocks.fetchQuote }));

import { clearPnlFactorCache, usePnlFactor } from "./usePnlFactor";

const detail = (currency?: string) => ({ instrument: currency ? { currency } : {}, dealingRules: {}, snapshot: {} });

afterEach(() => {
  clearPnlFactorCache();
  vi.clearAllMocks();
});

describe("usePnlFactor", () => {
  it("is 1 when the instrument trades in the account currency", async () => {
    mocks.fetchMarketDetail.mockResolvedValue(detail("USD"));
    const { result } = renderHook(() => usePnlFactor("US100", "capital", "capital:live", "USD"));
    await waitFor(() => expect(result.current).toBe(1));
    expect(mocks.fetchQuote).not.toHaveBeenCalled();
  });

  it("converts through the direct pair", async () => {
    mocks.fetchMarketDetail.mockResolvedValue(detail("EUR"));
    mocks.fetchQuote.mockImplementation(async (pair: string) =>
      pair === "EURUSD" ? { bid: 1.09, ask: 1.11, mid: 1.1 } : Promise.reject(new Error("404")),
    );
    const { result } = renderHook(() => usePnlFactor("DE40", "capital", "capital:live", "USD"));
    await waitFor(() => expect(result.current).toBeCloseTo(1.1));
  });

  it("inverts the reverse pair (a JPY instrument on a USD account)", async () => {
    mocks.fetchMarketDetail.mockResolvedValue(detail("JPY"));
    mocks.fetchQuote.mockImplementation(async (pair: string) =>
      pair === "USDJPY" ? { bid: 149, ask: 151, mid: 150 } : Promise.reject(new Error("404")),
    );
    const { result } = renderHook(() => usePnlFactor("USDJPY", "capital", "capital:live", "USD"));
    await waitFor(() => expect(result.current).toBeCloseTo(1 / 150));
  });

  it("stays null when the currency or the pair is unknown", async () => {
    mocks.fetchMarketDetail.mockResolvedValue(detail());
    const { result } = renderHook(() => usePnlFactor("X", "capital", "capital:live", "USD"));
    await waitFor(() => expect(mocks.fetchMarketDetail).toHaveBeenCalled());
    expect(result.current).toBeNull();
  });
});
