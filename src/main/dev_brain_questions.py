"""Select original interview questions inside the reader's authorized Git snapshot."""
from array import array
from itertools import islice
import re

from brainrag import index

from dev_brain_index import allowed


INTERVIEW_REQUEST = re.compile(r"面试(?:原?题|问题)|面经.{0,8}(?:题目|原题)|interview questions?", re.I)
BANK = re.compile(r"面试|面经|题库|题集|interview|question bank", re.I)
QUESTION_LABEL = re.compile(r"^(?:Q\s*\d*|问(?:题\s*\d*)?)\s*[:：.]", re.I)
NUMBERED = re.compile(r"^\d+[.、]\s*\S")
WRITEBACK = re.compile(r"/讨论/(?:[^/]+/第\d{4,}轮|阅读讨论-[^/]+)\.md$")
DEPTH = 40
EXCERPT_LIMIT = 4000
# BGE-M3 gives even unrelated questions a nearest neighbour. Keep exact lexical
# matches for rare identifiers whose semantic scores can fall below this floor.
MIN_QUESTION_COSINE = 0.50


def is_original_question(path, heading, body):
    if WRITEBACK.search(path) or heading.split(" / ", 1)[0] == "阅读讨论":
        return False
    first = body.strip().partition("\n")[0]
    title = re.sub(r"^#{1,6}\s+", "", first)
    labeled = QUESTION_LABEL.match(title)
    if title == first and not labeled:
        return False
    explicit_answer = re.search(r"\[原题\]\(|(?:参考)?答案[:：]|\bA[:：]", body, re.I)
    if not (labeled or "？" in title or "?" in title or (NUMBERED.match(title) and explicit_answer)):
        return False
    return bool(BANK.search(path + " " + heading) or "[原题](" in body)


def question_excerpt(connection, first):
    """Join only this question's continuation and subordinate answer sections."""
    section = dict(first)
    line_range = re.fullmatch(r"L(\d+)-L(\d+)", first["locator"])
    if not line_range:
        # Blueprint chunks have JSON pointers, not consecutive Markdown line ranges.
        return section
    start, end = map(int, line_range.groups())
    continuation = connection.execute(
        "SELECT * FROM chunks WHERE path=? AND rowid>? ORDER BY rowid", (first["path"], first["rowid"])
    )
    for row in continuation:
        same = row["heading"] == first["heading"]
        nested = first["heading"] and row["heading"].startswith(first["heading"] + " / ")
        if not (same or nested) or is_original_question(row["path"], row["heading"], row["body"]):
            break
        next_start, end_line = map(int, re.fullmatch(r"L(\d+)-L(\d+)", row["locator"]).groups())
        section["body"] += ("" if next_start == end else "\n") + row["body"]
        end = end_line
        if len(section["body"]) > EXCERPT_LIMIT:
            marker = "\n〔摘录已截断，完整内容请查看出处〕"
            section["body"] = section["body"][:EXCERPT_LIMIT - len(marker)] + marker
            break
    section["locator"] = f"L{start}-L{end}"
    return section


def ranked_questions(connection, meta, query, project, prefs):
    """Filter before taking each lane's top K so discussions cannot displace the original."""
    prefix = f"10-Projects/{project}/" if project else ""
    candidates = {}
    for row in connection.execute(
        """SELECT rowid, * FROM chunks WHERE substr(path,1,length(?))=?""", (prefix, prefix)
    ):
        if allowed(row["path"], prefs) and is_original_question(row["path"], row["heading"], row["body"]):
            candidates[row["rowid"]] = row
    if not candidates:
        return []

    # The document type is already enforced; rank using the topic extracted from the selection.
    topic = re.sub(r"面试(?:原?题|问题)|面经|原题|参考答案|答案|interview questions?", " ", query, flags=re.I).strip()
    words = set(index.terms(topic))
    if not words:
        # Without a topic this is a request to list examples from the bank.
        return list(islice(candidates.values(), 4))
    lanes = []
    expr = " OR ".join(f'"{word}"' for word in sorted(words))
    ordered = connection.execute("SELECT rowid FROM ft WHERE ft MATCH ? ORDER BY bm25(ft,3,1), rowid", (expr,))
    lexical = list(islice((r[0] for r in ordered if r[0] in candidates), DEPTH))
    if meta["model_digest"]:
        if index.model_digest() != meta["model_digest"]:
            raise ValueError("Embedding model mismatch")
        vector = index.embed([topic])[0]
        scores = {}
        for key, row in candidates.items():
            stored = array("f", row["vector"])
            score = sum(a * b for a, b in zip(vector, stored, strict=True))
            if score >= MIN_QUESTION_COSINE:
                scores[key] = score
        lanes.append(sorted(scores, key=scores.get, reverse=True)[:DEPTH])
        lexical = [key for key in lexical if key in scores or words.issubset(index.terms(candidates[key]["body"]))]
    lanes.append(lexical)

    ranks = {}
    for lane in lanes:
        for rank, key in enumerate(lane, 1):
            ranks[key] = ranks.get(key, 0.0) + 1 / (60 + rank)
    return [candidates[key] for key in sorted(ranks, key=lambda key: (-ranks[key], key))]
