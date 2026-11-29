// Admin-only demo publishing: POST the current workspace layout (captured the
// same way demoSnapshot.ts's captureDemoLayout does) plus a watchlist and a
// set of named canned backtests to `/api/admin/demo/publish`, and read back
// which publish is currently live. Settings' "Public demo" section is the only
// caller. There is ONE live demo: publishing replaces it. The store still
// keeps a row per publish, but no UI offers a rollback, so this module reads
// only the newest row (see fetchDemoLive). See auto_trader/api's demo router (backend/tests/test_demo_router.py)
// for the exact request/response shapes this mirrors.
import { API_BASE, apiFetch, errorDetail } from "./http";
import { captureDemoLayout, captureDemoLayoutFor } from "./demoSnapshot";
import { getPersistBroker } from "./persist/core";

export interface DemoLive {
  version: number;
  publishedBy: string | null;
  /** Epoch MILLISECONDS. The store keeps seconds (demo_store.py), so
   *  fetchDemoLive converts on the way in and callers can hand this straight
   *  to `new Date(...)`. */
  createdAt: number;
  size: number;
}

export interface PublishDemoOpts {
  watchlist: string[];
  backtests: { name: string; result: unknown }[];
}

export interface CurrentDemo {
  version: number;
  watchlist: string[];
  backtests: { name: string; result: unknown }[];
}

/** The currently published demo (for prefilling the admin editor), or null
 *  when nothing has been published yet (404). `/api/demo/snapshot` is public
 *  and unauthenticated (demoSnapshot.ts's own boot-time fetcher uses plain
 *  fetch for that reason), but apiFetch works fine against it too and this
 *  call is admin-only in practice, so it goes through the same client as
 *  every other call in this module. Deliberately separate from
 *  demoSnapshot.ts's fetchDemoSnapshot(): that one feeds the module-level
 *  singleton the live demo boot reads from, which this editor-prefill read
 *  must not disturb. */
export async function fetchCurrentDemo(): Promise<CurrentDemo | null> {
  const res = await apiFetch(`${API_BASE}/api/demo/snapshot`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(await errorDetail(res, `fetch failed (${res.status})`));
  const json = await res.json();
  const payload = json.payload ?? {};
  return {
    version: json.version as number,
    watchlist: Array.isArray(payload.watchlist) ? (payload.watchlist as string[]) : [],
    backtests: Array.isArray(payload.backtests)
      ? (payload.backtests as { name: string; result: unknown }[])
      : [],
  };
}

/** Publish the CURRENT workspace layout (whatever persist broker is active in
 *  this session) plus the given watchlist/backtests as a new demo version.
 *  Visitors are served on that same broker, so symbols are published as-is.
 *  Throws with the server's message on a 422. */
export async function publishDemo(opts: PublishDemoOpts): Promise<number> {
  return publishLayout(captureDemoLayout(), opts);
}

/** Publish ONE saved layout as the demo (the layout menu's per-row action):
 *  the payload's index carries just that layout, pointed at as the default,
 *  so a visitor boots straight into it. The live demo's watchlist and canned
 *  backtests are carried forward unchanged - this flow only swaps the layout;
 *  Settings > Public demo stays the place to edit those. */
export async function publishDemoLayoutOnly(id: string): Promise<number> {
  const captured = captureDemoLayoutFor(id);
  if (!captured) throw new Error("layout not found; save it first");
  const live = await fetchCurrentDemo();
  return publishLayout(captured, {
    watchlist: live?.watchlist ?? [],
    backtests: live?.backtests ?? [],
  });
}

// A live feed whose demo twin has the same symbols AND shares the saved
// layouts (one layout family, persist/core.ts), so the demo can be served on
// the twin. The server never serves a real-money broker to visitors.
const DEMO_TWIN: Record<string, string> = { "capital-live": "capital" };

/** The broker a publish from `broker` is served on. */
export function demoBrokerFor(broker: string): string {
  return DEMO_TWIN[broker] ?? broker;
}

async function publishLayout(
  layout: Record<string, string>,
  opts: PublishDemoOpts,
): Promise<number> {
  // The demo is served on the broker this workspace belongs to (or its demo
  // twin), so the layout's epics, drawings and scope keys stay valid unchanged.
  const body = {
    layout,
    broker: demoBrokerFor(getPersistBroker()),
    watchlist: [...new Set(opts.watchlist)],
    backtests: opts.backtests,
  };
  const res = await apiFetch(`${API_BASE}/api/admin/demo/publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await errorDetail(res, `publish failed (${res.status})`));
  const json = await res.json();
  return json.version as number;
}

/** The publish visitors are currently served, or null when nothing has been
 *  published. `/versions` answers newest-first, so the live one is row 0; the
 *  rest of the list is history the panel deliberately does not show. */
export async function fetchDemoLive(): Promise<DemoLive | null> {
  const res = await apiFetch(`${API_BASE}/api/admin/demo/versions`);
  if (!res.ok) throw new Error(await errorDetail(res, `read failed (${res.status})`));
  const json = await res.json();
  const rows = (json.versions ?? []) as DemoLive[];
  const live = rows[0];
  return live ? { ...live, createdAt: live.createdAt * 1000 } : null;
}
