"""Keys stored before the app rename move to the new prefix."""

import asyncio
import sqlite3

from chartkar.core.state_store import StateStore

OLD = "-".join(("auto", "trader"))


def test_legacy_keys_are_renamed_and_new_keys_win(tmp_path):
    db = tmp_path / "state.db"
    conn = sqlite3.connect(db)
    conn.execute(
        "CREATE TABLE app_state (user_id TEXT NOT NULL, key TEXT NOT NULL, "
        "value TEXT NOT NULL, updated_at INTEGER, PRIMARY KEY (user_id, key))"
    )
    conn.executemany(
        "INSERT INTO app_state VALUES (?, ?, ?, 0)",
        [
            ("u1", f"{OLD}.layouts", "old-only"),
            ("u1", f"{OLD}.settings", "old"),
            ("u1", "chartkar.settings", "new"),
            ("u1", "other", "x"),
        ],
    )
    conn.execute("PRAGMA user_version = 1")
    conn.commit()
    conn.close()

    store = StateStore(str(db))
    got = asyncio.run(store.get_all("u1"))
    assert got == {"chartkar.layouts": "old-only", "chartkar.settings": "new", "other": "x"}


def test_old_build_writes_land_under_new_prefix(tmp_path):
    store = StateStore(str(tmp_path / "state.db"))
    asyncio.run(store.set("u1", f"{OLD}.tabs", "v"))
    assert asyncio.run(store.get("u1", "chartkar.tabs")) == "v"
    assert asyncio.run(store.get("u1", f"{OLD}.tabs")) == "v"
    asyncio.run(store.delete("u1", f"{OLD}.tabs"))
    assert asyncio.run(store.get_all("u1")) == {}
