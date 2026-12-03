import { describe, expect, it } from "vitest";
import { migrateLegacyKeys, renameLegacyKey } from "./legacyStorageKeys";
import { MemStorage } from "./testMemStorage";

const OLD = ["auto", "trader"].join("-");

describe("legacy storage keys", () => {
  it("renames only legacy keys", () => {
    expect(renameLegacyKey(`${OLD}.b.capital.layouts`)).toBe("chartkar.b.capital.layouts");
    expect(renameLegacyKey(`${OLD}-preview.tabs`)).toBe("chartkar-preview.tabs");
    expect(renameLegacyKey("chartkar.tabs")).toBeNull();
  });

  it("moves legacy keys and keeps a value already under the new name", () => {
    const s = new MemStorage() as unknown as Storage;
    s.setItem(`${OLD}.layouts`, "old-only");
    s.setItem(`${OLD}.settings`, "old");
    s.setItem("chartkar.settings", "new");
    s.setItem("unrelated", "x");
    migrateLegacyKeys(s);
    expect(s.getItem("chartkar.layouts")).toBe("old-only");
    expect(s.getItem("chartkar.settings")).toBe("new");
    expect(s.getItem(`${OLD}.layouts`)).toBeNull();
    expect(s.getItem(`${OLD}.settings`)).toBeNull();
    expect(s.getItem("unrelated")).toBe("x");
  });
});
