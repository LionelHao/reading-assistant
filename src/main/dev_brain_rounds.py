"""Metadata for completed reading turns, derived from the same bytes as the search index."""
from dataclasses import dataclass
from datetime import date
import re

UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
RECORD = re.compile(rf"20-Areas/阅读/书籍/[\w -]{{1,120}}-([0-9a-f]{{12}})/讨论/({UUID})/第([0-9]{{4,9}})轮\.md")


@dataclass(frozen=True)
class Round:
    version: str
    session: str
    number: int
    created: str
    start: int
    reply: int
    end: int
    standalone: bool

    @property
    def locator(self):
        return f"L{self.start}-L{self.end}"

    def role(self, heading, location):
        span = re.fullmatch(r"L(\d+)-L(\d+)", location)
        if not span:
            return None
        first = int(span[1])
        prefix = f"阅读讨论 / 第 {self.number} 轮 / "
        if self.start <= first < self.reply and heading == prefix + "提问":
            return "reader"
        if self.reply <= first <= self.end and heading == prefix + "回复（complete）":
            return "partner"
        return None


def parse_round(path, raw):
    name = RECORD.fullmatch(path)
    if not name:
        return None
    version, session, sequence = name.groups()
    number = int(sequence)
    if number < 1 or f"{number:04d}" != sequence:
        return None
    text = raw.decode("utf-8")
    stamp = re.match(r'\A---\ntype: "note"\ncreated: "(\d{4}-\d{2}-\d{2})"\n', text)
    if not stamp or not re.search(r"^# 阅读讨论$", text, re.M):
        return None
    try:
        created = date.fromisoformat(stamp[1]).isoformat()
    except ValueError:
        return None
    lines = text.split("\n")
    # Nested/malformed headings cannot reliably distinguish reader and partner.
    markers = [(i, line) for i, line in enumerate(lines)
               if re.fullmatch(r"## 第 \d+ 轮|### (?:提问|回复（.*）|引用)", line)]
    labels = [f"## 第 {number} 轮", "### 提问", "### 回复（complete）"]
    if [line for _, line in markers] not in (labels, [*labels, "### 引用"]):
        return None
    start, reply = markers[1][0], markers[2][0]
    end = markers[3][0] if len(markers) == 4 else len(lines)
    while end > reply and not lines[end - 1].strip():
        end -= 1
    if (not any(line.strip() for line in lines[start + 1:reply]) or end <= reply + 1
            or "\n".join(lines[reply + 1:end]).strip() == "（没有可见回复）"):
        return None
    standalone = len(markers) == 3 and len(raw) <= 16000 and not re.search(r"^\s*###\s*引用", text, re.M)
    return Round(version, session, number, created, start + 1, reply + 1, end, standalone)


def prepare(conn):
    # No transcripts or reader-owned marks are copied into this disposable projection.
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS reading_rounds(
          path TEXT PRIMARY KEY, version TEXT NOT NULL, session TEXT NOT NULL,
          number INTEGER NOT NULL, created TEXT NOT NULL, locator TEXT NOT NULL, standalone INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS reading_dates ON reading_rounds(created);
        CREATE INDEX IF NOT EXISTS reading_session ON reading_rounds(session,number);
        CREATE TABLE IF NOT EXISTS reading_blocks(
          chunk TEXT PRIMARY KEY, path TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('reader','partner'))
        );
        CREATE INDEX IF NOT EXISTS reading_path ON reading_blocks(path);
    """)


def register(conn, path, raw):
    entry = parse_round(path, raw)
    if entry:
        conn.execute("INSERT INTO reading_rounds VALUES(?,?,?,?,?,?,?)",
                     (path, entry.version, entry.session, entry.number, entry.created, entry.locator, entry.standalone))
    return entry
