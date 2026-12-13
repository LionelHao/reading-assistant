"""Read private discussion locators from a committed snapshot. An offer never returns old words."""
from collections import Counter
from contextlib import closing, contextmanager
from datetime import date
import hashlib
import re
from pathlib import Path

from brainrag import index
from dev_brain_discovery import REVISION, discover
from dev_brain_index import (LAYOUT, SnapshotUnavailable, connect_readonly, git, mirror_root,
                             require_scope, verify_source)
from dev_brain_rounds import RECORD, UUID, parse_round


def validate_options(options):
    fields = {"marks", "preferred", "exclude", "allowVersions", "denyVersions"}
    flags = {"reflection", "queryEmbedding"}
    if not isinstance(options, dict) or set(options) - fields - flags - {"from", "to", "matched", "priority"}:
        raise ValueError("Invalid discovery options")
    if "priority" in options:
        refs = options["priority"]
        if (options.get("reflection") is not True or not isinstance(refs, list) or len(refs) > 3
                or any(not isinstance(r, dict) or set(r) != {"session", "round"}
                       or not isinstance(r["session"], str) or not re.fullmatch(UUID, r["session"])
                       or type(r["round"]) is not int or not 0 < r["round"] <= 999999999 for r in refs)):
            raise ValueError("Invalid research priority")
    if any(type(options[k]) is not bool for k in flags if k in options):
        raise ValueError("Invalid review mode")
    for name in ("from", "to"):
        if name in options:
            value = options[name]
            if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
                raise ValueError("Invalid review date")
    if options.get("from", "") > options.get("to", "9999-12-31"):
        raise ValueError("Invalid review interval")
    for name in fields:
        pattern = r"[0-9a-f]{12}" if name.endswith("Versions") else UUID
        values = options.get(name, [])
        if not isinstance(values, list) or not all(isinstance(v, str) and re.fullmatch(pattern, v) for v in values):
            raise ValueError("Invalid discovery scope")


def validate_selection(paths, options, verify):
    if not isinstance(paths, list) or len(paths) > 9 or not all(
        isinstance(p, str) and RECORD.fullmatch(p) for p in paths
    ) or len(set(paths)) != len(paths):
        raise ValueError("Invalid recall paths")
    sessions = Counter(RECORD.fullmatch(p)[2] for p in paths)
    if len(sessions) > 3 or any(n > 3 for n in sessions.values()):
        raise ValueError("Too many sessions or turns")
    if "matched" in options:
        matched = options["matched"]
        if (not verify or not paths or not isinstance(matched, list) or len(matched) != len(sessions)
                or not all(p in paths for p in matched)
                or set(RECORD.fullmatch(p)[2] for p in matched) != set(sessions)):
            raise ValueError("Invalid frozen selection")


def restrict(conn, session, options):
    excluded = set(options.get("exclude", [])) | {session}
    denied = set(options.get("denyVersions", []))
    allowed = set(options["allowVersions"]) if "allowVersions" in options else None
    first, last = options.get("from", ""), options.get("to", "9999-12-31")

    def eligible(identifier, version, created):
        return (first <= created <= last and identifier not in excluded
                and version not in denied and (allowed is None or version in allowed))

    conn.create_function("eligible", 3, eligible, deterministic=True)
    conn.execute("""CREATE TEMP VIEW eligible_rounds AS
        SELECT * FROM reading_rounds WHERE eligible(session,version,created)""")


def record(conn, sha, path, matched, approved):
    row = conn.execute("""SELECT oid,created,locator,standalone FROM eligible_rounds
                         JOIN files USING(path) WHERE path=?""", (path,)).fetchone()
    if not row:
        return None
    oid, created, locator, standalone = row
    # Never allow a partial Git clone to fetch a missing blob during discovery.
    raw = git(mirror_root(), "-c", "protocol.allow=never", "-c", "protocol.https.allow=never",
              "cat-file", "blob", f"{sha}:{path}")
    entry = parse_round(path, raw)
    if (hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest() != oid or not entry
            or (entry.created, entry.locator, entry.standalone) != (created, locator, standalone)):
        raise SnapshotUnavailable("过往讨论版本已变化，请等待索引更新。")
    meta = dict(path=path, sha=sha, oid=oid, locator=locator,
                date=created, matched=matched, standalone=entry.standalone)
    if standalone and path in approved:
        meta["original"] = raw.decode("utf-8")
    return meta


def matches(conn, sha, ranked, approved, reasons):
    found, seen = [], set()
    conn.create_function("revision", 1, lambda body: bool(REVISION.search(body)), deterministic=True)
    for path, reason in ranked.items():
        folder, _ = path.rsplit("/", 1)
        _, identifier, sequence = RECORD.fullmatch(path).groups()
        if identifier in seen:
            continue
        hit = record(conn, sha, path, True, approved)
        if not hit:
            continue
        if reasons:
            hit["reason"] = reason
        seen.add(identifier)
        nearby, revisions = {}, set()
        for name, number, changed in conn.execute("""
            SELECT r.path,r.number,max(revision(c.body))
            FROM eligible_rounds r JOIN reading_blocks b ON r.path=b.path
            JOIN chunks c ON c.id=b.chunk
            WHERE r.session=? AND b.role='reader' GROUP BY r.path
        """, (identifier,)):
            if name.rsplit("/", 1)[0] == folder and name != path:
                nearby[number] = name
                if changed:
                    revisions.add(number)
        number = int(sequence)
        later = sorted(n for n in nearby if n > number)
        changed = [n for n in later if n in revisions]
        related = [n for n in later if nearby[n] in ranked]
        # Keep the latest reader correction even when an adjacent response is available.
        picks = dict.fromkeys(changed[-1:] + [number + 1] + related[-1:] + [number - 1])
        group = {number: hit}
        for n in picks:
            if n in nearby and len(group) < 3:
                other = record(conn, sha, nearby[n], False, approved)
                if other:
                    group[n] = other
        found.extend(group[n] for n in sorted(group))
        if len(seen) == 3:
            break
    return found


@contextmanager
def snapshot(db):
    with closing(connect_readonly(db)) as conn:
        conn.execute("BEGIN")
        meta = dict(conn.execute("SELECT key,value FROM meta"))
        if (meta.get("layout") != LAYOUT or meta.get("format") != index.FORMAT
                or db.with_suffix(".error").exists()):
            raise SnapshotUnavailable("过往讨论索引暂不可用。")
        require_scope(db, meta)
        yield conn, meta
        require_scope(db, meta)
        if db.with_suffix(".error").exists():
            raise SnapshotUnavailable("过往讨论索引暂不可用。")


def verify_review(db: Path, sources):
    # Publication rechecks only the chosen objects. It cannot fetch original
    # words, discover more sources, or trigger an index refresh.
    if (not isinstance(sources, list) or not 1 <= len(sources) <= 9
            or not all(isinstance(source, dict) and set(source) == {"path", "oid"}
                       and isinstance(source["oid"], str) and re.fullmatch("[0-9a-f]{40}", source["oid"])
                       for source in sources)):
        return False
    try:
        validate_selection([source["path"] for source in sources], {}, True)
        with snapshot(db) as (conn, _):
            return all(conn.execute("""
                SELECT 1 FROM reading_rounds JOIN files USING(path)
                WHERE path=:path AND oid=:oid
            """, source).fetchone() for source in sources)
    except ValueError:
        return False


def recall(db: Path, query: str, session: str, explicit: bool, verify: bool,
           approved_paths: list[str] | None = None, options=None):
    scoped = options is not None
    if not scoped:
        options = {}
    validate_options(options)
    if (not isinstance(query, str) or (not query.strip() and not options.get("reflection")) or len(query) > 1000
            or not isinstance(session, str) or not re.fullmatch(UUID, session)
            or type(explicit) is not bool or type(verify) is not bool):
        raise ValueError("Invalid recall input")
    paths = [] if approved_paths is None else approved_paths
    validate_selection(paths, options, verify)
    with snapshot(db) as (conn, meta):
        restrict(conn, session, options)
        if verify:
            verify_source(mirror_root(), meta["sha"])
        approved = set(paths) if verify else set()
        if "matched" in options:
            # Never rank again on approval. A newly matching fourth discussion
            # or a change in embedding availability cannot replace a chosen turn.
            result = [record(conn, meta["sha"], p, p in options["matched"], approved) for p in paths]
            if any(row is None for row in result):
                raise SnapshotUnavailable("回看范围已变化，请重新选择。")
        else:
            query_vector = None
            if (scoped and query.strip() and not verify and options.get("queryEmbedding", True)
                    and meta["model_digest"] and conn.execute("SELECT 1 FROM eligible_rounds LIMIT 1").fetchone()):
                from dev_brain_query_vector import local_query
                query_vector = local_query(query, meta["model_digest"])
            ranked = discover(conn, query, explicit, options, bool(meta["model_digest"]), query_vector)
            result = matches(conn, meta["sha"], ranked, approved, scoped)
            if scoped and approved:
                result = [row for row in result if row["path"] in approved]
        return result
