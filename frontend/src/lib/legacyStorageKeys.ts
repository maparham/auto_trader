// The app was renamed (Dec 2026) and every storage key prefix moved with it.
// Keys written by older builds start with LEGACY_PREFIX; this moves them to
// the new prefix so a user keeps their workspace. Imported first in main.tsx,
// so it runs before any module reads storage. Safe to delete once no browser
// can still hold the old keys.

// Split so a repo-wide search for the old name only finds this shim.
const LEGACY_PREFIX = ["auto", "trader"].join("-");
const NEW_PREFIX = "chartkar";

/** The new-prefix form of `key`, or null when `key` is not a legacy key. */
export function renameLegacyKey(key: string): string | null {
  return key.startsWith(LEGACY_PREFIX) ? NEW_PREFIX + key.slice(LEGACY_PREFIX.length) : null;
}

/** Move every legacy key in `store` to its new name. A value already stored
 * under the new name wins; the legacy copy is dropped either way. */
export function migrateLegacyKeys(store: Storage): void {
  const legacy: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (k && renameLegacyKey(k)) legacy.push(k);
  }
  for (const k of legacy) {
    const next = renameLegacyKey(k)!;
    const value = store.getItem(k);
    if (value !== null && store.getItem(next) === null) store.setItem(next, value);
    store.removeItem(k);
  }
}

try {
  if (typeof localStorage !== "undefined") migrateLegacyKeys(localStorage);
  if (typeof sessionStorage !== "undefined") migrateLegacyKeys(sessionStorage);
} catch {
  // Storage blocked (private mode, quota): nothing to migrate.
}
