"""Run only the production open-topic selector on a synthetic in-memory index."""
from array import array
from contextlib import closing
import hashlib
import json
import math
from pathlib import Path
import sqlite3
import sys
from types import ModuleType


def offline(event, _):
    if event.startswith(("socket.", "subprocess.")) or event == "os.system":
        raise RuntimeError("No external calls in the offline selector")


sys.addaudithook(offline)


def no_search(*_):
    raise RuntimeError("A blank review must never tokenize a query")


# The module imports the tokenizer for non-empty queries. Never load brainrag
# or its configuration; fail closed if a future revision needs this port.
stub = ModuleType("brainrag.chunks")
stub.terms = no_search
sys.modules[stub.__name__] = stub
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "src" / "main"))
from dev_brain_discovery import discover


def vector(text):
    """Model-free, deterministic character counts in the production blob format."""
    values = [0] * 1024
    for char in text.casefold():
        if char.isalnum():
            bucket = int.from_bytes(hashlib.blake2s(char.encode(), digest_size=2).digest(), "big")
            values[bucket % len(values)] += 1
    length = math.hypot(*values)
    return array("f", (count / length for count in values)).tobytes() if length else None


def candidates(database, sessions):
    database.execute("PRAGMA temp_store=MEMORY")
    database.executescript("""
        CREATE TABLE eligible_rounds(path TEXT PRIMARY KEY, session TEXT, version TEXT, created TEXT);
        CREATE TABLE chunks(id INTEGER PRIMARY KEY, body TEXT, vector BLOB);
        CREATE TABLE reading_blocks(chunk INTEGER PRIMARY KEY, path TEXT, role TEXT);
    """)
    by_path = {}
    for session in sessions:
        for number, text in enumerate(session["readers"], 1):
            key = f'{session["id"]}/{number}'
            by_path[key] = (session["id"], number)
            database.execute("INSERT INTO eligible_rounds VALUES(?,?,?,?)",
                             (key, session["id"], session["version"], session["date"]))
            chunk = database.execute("INSERT INTO chunks(body,vector) VALUES(?,?)",
                                     (text, vector(text))).lastrowid
            database.execute("INSERT INTO reading_blocks VALUES(?,?,?)", (chunk, key, "reader"))
    ranked = discover(database, "", True, {"reflection": True}, indexed_vectors=True)
    return [{"id": by_path[path][0], "round": by_path[path][1], "reason": reason}
            for path, reason in list(ranked.items())[:3]]


with closing(sqlite3.connect(":memory:")) as conn:
    print(json.dumps(candidates(conn, json.load(sys.stdin.buffer))))
