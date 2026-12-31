#!/usr/bin/env python3
"""Minimal zero-dependency Python sqlite3 fallback bridge for Node < 22.5."""

import json
import sqlite3
import sys


def main():
    payload = json.loads(sys.stdin.buffer.read() or b"{}")
    db_path = payload["db_path"]
    ops = payload.get("ops", [])
    conn = sqlite3.connect(db_path, timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    results = []
    try:
        with conn:
            for op in ops:
                kind = op.get("kind", "all")
                sql = op["sql"]
                params = op.get("params") or []
                if kind == "exec":
                    conn.executescript(sql)
                    results.append({"ok": True})
                elif kind == "run":
                    cur = conn.execute(sql, params)
                    results.append({"changes": cur.rowcount, "lastInsertRowid": cur.lastrowid})
                elif kind == "get":
                    row = conn.execute(sql, params).fetchone()
                    results.append(dict(row) if row is not None else None)
                else:
                    rows = conn.execute(sql, params).fetchall()
                    results.append([dict(r) for r in rows])
    finally:
        conn.close()
    # Windows 控制台编码不是 UTF-8，直接读写字节
    sys.stdout.buffer.write(json.dumps({"ok": True, "results": results}, ensure_ascii=False).encode("utf-8"))


if __name__ == "__main__":
    main()
