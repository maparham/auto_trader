// @vitest-environment jsdom
//
// Hosted mode, empty backend snapshot = a FRESH ACCOUNT: the hydrate must NOT
// seed the backend from this browser's localStorage (that would leak another
// account's workspace on a shared machine) — it clears the mirrored keys
// instead, keeping device-local ones.
import { afterEach, expect, it, vi } from "vitest";
import { installMemStorage } from "../testMemStorage";

installMemStorage();

vi.mock("../authToken", () => ({
  CLERK_ENABLED: true,
  getAuthToken: async () => null,
  hasTokenGetter: () => false,
  setTokenGetter: () => {},
}));

import { hydrateFromBackend } from "./core";

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("clears mirrored keys instead of seeding when backend is empty in hosted mode", async () => {
  localStorage.setItem("chartkar.b.capital.layouts", "[1]");
  localStorage.setItem("chartkar.b.capital.activeLayoutId", '"x"'); // device-local: kept
  // AccountGate's stamp: never mirrored, so it must survive the wipe (and the
  // non-empty prune below) — deleting it makes EVERY reload look like an
  // account switch, wiping all device-local state each page load.
  localStorage.setItem("chartkar.lastUserId", "user_1");
  localStorage.setItem("unrelated.key", "1");
  const puts: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") puts.push(String(url));
    return new Response("{}", { status: 200 });
  }));
  await hydrateFromBackend();
  expect(puts).toEqual([]); // no seeding
  expect(localStorage.getItem("chartkar.b.capital.layouts")).toBeNull();
  expect(localStorage.getItem("chartkar.b.capital.activeLayoutId")).toBe('"x"');
  expect(localStorage.getItem("chartkar.lastUserId")).toBe("user_1");
  expect(localStorage.getItem("unrelated.key")).toBe("1");
});

it("keeps the lastUserId stamp through a non-empty hydrate's prune", async () => {
  localStorage.setItem("chartkar.lastUserId", "user_1");
  localStorage.setItem("chartkar.b.capital.stale", "1"); // absent from snapshot: pruned
  vi.stubGlobal("fetch", vi.fn(async () =>
    new Response(JSON.stringify({ "chartkar.b.capital.layouts": [1] }), { status: 200 }),
  ));
  await hydrateFromBackend();
  expect(localStorage.getItem("chartkar.b.capital.stale")).toBeNull();
  expect(localStorage.getItem("chartkar.lastUserId")).toBe("user_1");
});

it("keeps the mobileBoot stamp through a non-empty hydrate's prune", async () => {
  // Written raw by src/lib/mobileBoot.ts, never mirrored — must survive the
  // absent-from-snapshot prune just like lastUserId, or the mobile PWA shell
  // forgets its boot-branch decision a beat after each hydrate.
  localStorage.setItem("chartkar.mobileBoot", "1");
  localStorage.setItem("chartkar.b.capital.stale", "1"); // absent from snapshot: pruned
  vi.stubGlobal("fetch", vi.fn(async () =>
    new Response(JSON.stringify({ "chartkar.b.capital.layouts": [1] }), { status: 200 }),
  ));
  await hydrateFromBackend();
  expect(localStorage.getItem("chartkar.b.capital.stale")).toBeNull();
  expect(localStorage.getItem("chartkar.mobileBoot")).toBe("1");
});
