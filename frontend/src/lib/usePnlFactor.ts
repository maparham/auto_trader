import { useEffect, useState } from "react";
import { fetchMarketDetail } from "./feed";
import { fetchQuote, type TradeAccount } from "./trading";

// Account money per 1.0 price move per 1 unit of quantity. Capital and mt5-self
// give quantity in units (mt5-self multiplies lots by the contract size), so the
// only conversion left is FX. Other brokers (IG deals in contracts with a value
// per point) get null, since units × move would be far off. P/L is in the instrument's currency, and the
// account may hold another. The FX rate comes from the same broker's quote
// of the pair. null = the currency or the pair is unknown, and the ticket
// shows no money rather than a wrong figure.

const UNIT_BROKERS = new Set(["capital", "mt5-self"]);
const TTL_MS = 60_000;
const cache = new Map<string, { at: number; value: Promise<number | null> }>();

async function fxRate(from: string, to: string, account: TradeAccount): Promise<number | null> {
  const mid = async (pair: string) => {
    try {
      const q = await fetchQuote(pair, account);
      return q.bid != null && q.ask != null && q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : null;
    } catch {
      return null;
    }
  };
  const direct = await mid(`${from}${to}`); // EURUSD: USD per EUR
  if (direct != null) return direct;
  const inverse = await mid(`${to}${from}`);
  return inverse != null ? 1 / inverse : null;
}

async function compute(
  epic: string,
  brokerId: string,
  account: TradeAccount,
  accountCcy: string,
): Promise<number | null> {
  const detail = await fetchMarketDetail(epic, brokerId).catch(() => null);
  const ccy = detail?.instrument?.currency;
  if (typeof ccy !== "string" || !ccy) return null;
  if (ccy === accountCcy) return 1;
  return fxRate(ccy, accountCcy, account);
}

function lookup(epic: string, brokerId: string, account: TradeAccount, accountCcy: string) {
  const key = [brokerId, account, epic, accountCcy].join("\u0000");
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = compute(epic, brokerId, account, accountCcy);
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** The P/L factor for `epic` on `account`, or null while unknown. */
export function usePnlFactor(
  epic: string,
  brokerId: string,
  account: TradeAccount,
  accountCcy: string | null | undefined,
): number | null {
  const [factor, setFactor] = useState<number | null>(null);
  useEffect(() => {
    setFactor(null);
    if (!epic || !accountCcy || !UNIT_BROKERS.has(brokerId)) return;
    let alive = true;
    void lookup(epic, brokerId, account, accountCcy).then((v) => alive && setFactor(v));
    return () => {
      alive = false;
    };
  }, [epic, brokerId, account, accountCcy]);
  return factor;
}

/** Test seam: forget every cached factor. */
export function clearPnlFactorCache(): void {
  cache.clear();
}
