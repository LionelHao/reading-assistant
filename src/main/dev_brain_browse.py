"""Directory metadata and exact-document selection from a scoped SQLite chunks view."""
from collections import Counter
from heapq import nlargest
from itertools import groupby
from pathlib import Path
import re

from brainrag import index


FIELDS = {
    "folders": {"op", "query", "offset"},
    "documents": {"op", "folder", "revision", "query", "offset"},
    "names": {"op", "folder", "revision", "query", "offset"},
    "read": {"op", "path", "revision", "query"},
}
PAGE_SIZE = 30
# Match the rendered directory names in application/note-browser.ts as well as the indexed names.
ROOTS = {
    "10-Projects": "项目", "20-Areas": "领域", "30-Knowledge": "知识笔记",
    "40-Archive": "归档", "40-Resources": "参考资料", "50-Atlas": "主题地图",
    "Daily": "日记", "00-Inbox": "收件箱",
}


def safe_name(name):
    return (isinstance(name, str) and 0 < len(name) <= 1024
            and name.split("/", 1)[0] in ROOTS
            and not re.search(r"[\\\x00-\x1f\x7f-\x9f]", name)
            and all(part.strip() and not part.startswith(".") for part in name.split("/")))


def validate(request, sources):
    op = request.get("op") if isinstance(request, dict) else None
    if (not isinstance(op, str) or FIELDS.get(op) != set(request)
            or not any(sources[s] for s in ("work", "viewpoints", "daily", "inbox"))):
        raise ValueError("Invalid browsing request")
    query = request["query"]
    if not isinstance(query, str) or len(query) > 500 or (op == "read" and not query.strip()):
        raise ValueError("Invalid document query")
    if "offset" in request and (type(request["offset"]) is not int or not 0 <= request["offset"] <= 1_000_000):
        raise ValueError("Invalid directory offset")
    if op != "folders":
        revision = request["revision"]
        if (not isinstance(revision, str) or not re.fullmatch(r"[0-9a-f]{40}", revision)
                or not safe_name(request["path" if op == "read" else "folder"])):
            raise ValueError("Invalid document reference")


def folders(conn, query, offset):
    paths = (row["path"] for row in conn.execute("SELECT DISTINCT path FROM chunks"))
    counts = Counter(path.rsplit("/", 1)[0] for path in paths if safe_name(path) and "/" in path)
    matches = []
    for folder in sorted(counts):
        root, *parts = folder.split("/")
        label = " · ".join([ROOTS[root], *parts])
        if query in label.casefold() or query in folder.casefold():
            matches.append(dict(folder=folder, count=counts[folder]))
    return dict(total=len(matches), folders=matches[offset:offset + PAGE_SIZE])


def visible_chunks(rows):
    # Front matter may span several chunks, or share one with the first paragraph.
    metadata = False
    for i, row in enumerate(rows):
        body = row["body"]
        if i == 0 and (opening := re.match(r"^\s*---[ \t]*\r?(?:\n|$)", body)):
            metadata = True
            body = body[opening.end():]
        if metadata:
            closing = re.search(r"^(?:---|\.\.\.)[ \t]*\r?$", body, re.M)
            if not closing:
                continue
            metadata = False
            body = body[closing.end():].lstrip("\r\n")
            row = dict(row, body=body)
        if body.strip():
            yield row


def describe(path, rows):
    headings = []
    first = ""
    for row in visible_chunks(rows):
        for heading in row["heading"].split(" / "):
            heading = " ".join(heading.split())
            if heading and heading not in headings:
                headings.append(heading)
        if not first:
            first = next((line.strip() for line in row["body"].splitlines()
                          if line.strip() and not re.match(r"^#{1,6}\s", line)), "")
        if len(headings) >= 5:
            break
    title = headings[0] if headings else Path(path).stem
    summary = "、".join(headings[1:]) or first
    return dict(path=path, title=title[:160], summary=summary[:100])


def documents(conn, folder, query, offset, *, names_only=False):
    # A literal prefix and immediate parent check keep nested and similarly named folders separate.
    prefix = folder + "/"
    where = "WHERE substr(path,1,length(?))=? AND instr(substr(path,length(?)+1),'/')=0"
    params = (prefix, prefix, prefix)
    # An unfiltered page needs no previews outside the requested window. A
    # names-only request must never fetch a heading or body, even for filtering.
    if not query or names_only:
        rows = conn.execute("SELECT DISTINCT path FROM chunks " + where + " ORDER BY path", params)
        paths = [row["path"] for row in rows if safe_name(row["path"])
                 and (not query or query in Path(row["path"]).name.casefold())]
        page = []
        for path in paths[offset:offset + PAGE_SIZE]:
            if names_only:
                page.append(dict(path=path, title=Path(path).stem[:160], summary=""))
            else:
                chunks = conn.execute("SELECT heading, body FROM chunks WHERE path=? ORDER BY rowid", (path,))
                page.append(describe(path, chunks))
        return dict(total=len(paths), documents=page)

    rows = conn.execute("SELECT path, heading, body FROM chunks " + where + " ORDER BY path, rowid", params)
    page = []
    total = 0
    for path, group in groupby(rows, key=lambda r: r["path"]):
        if not safe_name(path):
            continue
        doc = describe(path, group)
        if not any(query in s.casefold() for s in (Path(path).name, doc["title"], doc["summary"])):
            continue
        if offset <= total < offset + PAGE_SIZE:
            page.append(doc)
        total += 1
    return dict(total=total, documents=page)


def select_chunks(conn, path, query):
    rows = conn.execute("""SELECT id, path, heading, locator, body FROM chunks
                           WHERE path=? ORDER BY rowid""", (path,))
    terms = set(index.terms(query))

    def score(row):
        text = row["heading"] + "\n" + row["body"]
        return (query in text.casefold(), len(terms.intersection(index.terms(text))))

    ranked = nlargest(4, ((score(row), row) for row in visible_chunks(rows)), key=lambda pair: pair[0])
    if not ranked:
        raise ValueError("Unavailable document")
    return [row for rank, row in ranked if any(rank)] or [ranked[0][1]]
