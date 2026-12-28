#!/usr/bin/env python3
"""Keeps the list the Backup screen searches: every path any copy holds, one per line.

    restic ls SNAPSHOT --json | index.py INDEX_FILE

Line 1: "#", when the newest copy was made. Then: path, kind (d/f/l), size, changed, last seen in a copy. Tabs between.
A path the newest copy does not have keeps its older "last seen": it was deleted, and can still be brought back.
A folder's size is what is in it now. Feed copies oldest first when building from nothing.
"""

import json
import os
import re
import sys
from datetime import datetime

target = sys.argv[1]
seconds = lambda text: int(datetime.fromisoformat(re.sub(r"\.\d+", "", text)).timestamp())

rows = {}
try:
    with open(target, encoding="utf-8", errors="surrogateescape") as old:
        next(old)
        for line in old:
            path, kind, size, changed, seen = line.rstrip("\n").split("\t")
            rows[path] = (kind, int(size), int(changed), int(seen))
except (FileNotFoundError, StopIteration):
    pass

lines = iter(sys.stdin)
made = seconds(json.loads(next(lines))["time"])
inside = {}
for line in lines:
    item = json.loads(line)
    path = item.get("path")
    if item.get("struct_type") != "node" or not path or "\t" in path or "\n" in path:
        continue
    kind = {"dir": "d", "file": "f"}.get(item["type"], "l")
    size = item.get("size", 0)
    rows[path] = (kind, size, max(0, seconds(item["mtime"])), made)
    if size:
        at = path.rfind("/")
        while at > 0:
            path = path[:at]
            inside[path] = inside.get(path, 0) + size
            at = path.rfind("/")

if not any(row[3] == made for row in rows.values()):
    sys.exit("the copy lists no files")
with open(target + ".new", "w", encoding="utf-8", errors="surrogateescape") as new:
    new.write(f"#\t{made}\n")
    for path in sorted(rows):
        kind, size, changed, seen = rows[path]
        if kind == "d" and seen == made:
            size = inside.get(path, 0)
        new.write(f"{path}\t{kind}\t{size}\t{changed}\t{seen}\n")
os.replace(target + ".new", target)
