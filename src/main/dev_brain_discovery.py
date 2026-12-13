"""On-demand discovery over eligible turns. No model, network or persistent state here."""
from array import array
from dataclasses import dataclass
from itertools import combinations
import math
import re
import unicodedata

from brainrag.chunks import terms
from dev_brain_comparison import comparisons

# Generic requests and time references should not retrieve every conversation.
BOILERPLATE = re.compile(
    r"我[们的]|你[们的]|这个|那个|那些|这些|当年|当时|以前|之前|曾经|上次|过去|后来|那次|当初|现在|"
    r"提到|发生|说过|觉得|认为|记得|记忆|回忆|讨论|聊过|关于|相关|怎么|如何|为什么|什么|是否|可以|"
    r"如果|会不会|不会|一个|就是|其实|可能|还是|应该|知识库|阅读伙伴|帮我|查找|看看|一下|原文|这段|问题|"
    r"\b(?:this|that|about|could|would|please|remember|earlier|discussed|where|were|what|when|with|from|your|the|and)\b"
)
# A small, local vocabulary bridges different descriptions of a motive. Require
# an actual matching phrase in both texts; an isolated bigram is not a synonym.
CONCEPTS = (
    ("别人认可", "别人的认可", "外界认可", "外部奖励", "外在奖励", "外部激励", "外在激励",
     "他人评价", "外界评价", "渴望认可", "被人看见", "没人看", "没人知道", "排名", "排行榜", "读书榜", "积分榜"),
    ("内在动力", "内在动机", "内驱力", "自我驱动", "兴趣驱动"),
    ("害怕失败", "恐惧失败", "畏惧失败", "害怕犯错", "不敢犯错"),
)
REVISION = re.compile(r"更正|改口|修正|收回|我.{0,6}(?:说错|想错|看错|改变了?看法|不再这么想|改变了?主意)")


def keywords(text):
    topic = BOILERPLATE.sub(" ", unicodedata.normalize("NFKC", text).lower())
    return {word for word in terms(topic) if len(word) >= (3 if word.isascii() else 2)}


# Retrieval heuristics only. A shared embedding or word can suggest a comparison,
# never identify an author's view, a motive, or whether a question is settled.
LOOKUP = re.compile(
    r"第几页|哪一?页|页码|第几章|哪一?章|读音|拼音|怎么读(?=\s*(?:[？?。]|$))|逐字|摘录|翻译|出处|目录|"
    r"\b(?:pronounce|page number|translate)\b", re.I)
QUESTION = re.compile(r"[?？]|怎么|怎样|如何|为什么|是不是|能不能|想不通|说不清|困惑")
MIN_SIMILARITY = 0.60
MAX_COMPARISONS_POOL = 96


def prose(body):
    return "\n".join(line for line in body.splitlines() if not line.lstrip().startswith(("#", ">"))).strip()


def filter_lookups(conn, query, options):
    # Apply to the whole turn before the FTS cutoff and before vector sampling.
    # Do not change which later corrections can be verified within the session.
    if LOOKUP.search(query):
        conn.execute("CREATE TEMP VIEW candidates AS SELECT * FROM eligible_rounds")
        return
    pinned = set(options.get("marks", [])) | set(options.get("preferred", []))
    conn.create_function("lookup_only", 2, lambda session, body: session not in pinned
                         and bool(LOOKUP.search(prose(body))), deterministic=True)
    conn.execute("""CREATE TEMP VIEW candidates AS
        SELECT * FROM eligible_rounds r WHERE NOT EXISTS (
            SELECT 1 FROM reading_blocks b JOIN chunks c ON c.id=b.chunk
            WHERE b.path=r.path AND b.role='reader' AND lookup_only(r.session,c.body)
        )""")


def lexical(conn, query, explicit, reader_only):
    groups = [group for group in CONCEPTS if any(phrase in query for phrase in group)]
    words = keywords(query)
    expanded = words.union(*(keywords(" ".join(group)) for group in groups))
    scores = {}
    if not expanded:
        return scores
    expr = "body: (" + " OR ".join(f'"{word}"' for word in sorted(expanded)) + ")"
    rows = conn.execute("""
        SELECT r.path,c.body FROM ft JOIN chunks c ON c.rowid=ft.rowid
        JOIN reading_blocks b ON b.chunk=c.id
        JOIN candidates r ON r.path=b.path
        WHERE ft MATCH ? AND (NOT ? OR b.role='reader')
        ORDER BY bm25(ft,0,1),r.path,c.id LIMIT 96
    """, (expr, reader_only))
    for path, body in rows:
        text = prose(body)
        overlap = words & keywords(text)
        score = sum(2 if word.isascii() and len(word) >= 5 else 1 for word in overlap)
        score += 2 * sum(any(phrase in text for phrase in group) for group in groups)
        if score >= (1 if explicit else 2):
            scores[path] = max(scores.get(path, 0), score)
    return scores


def vector(blob):
    if not isinstance(blob, bytes) or len(blob) != 1024 * array("f").itemsize:
        return None
    values = array("f", blob)
    norm = math.fsum(v*v for v in values)
    if not math.isfinite(norm) or abs(norm - 1) > 0.001:
        return None
    return values


@dataclass(frozen=True)
class Question:
    path: str
    session: str
    version: str
    created: str
    text: str
    embedding: array | None


def questions(conn, vectors):
    # Count a turn once even if its reader's question spans several chunks.
    rows = conn.execute("""
        SELECT r.path,r.session,r.version,r.created,c.body,CASE WHEN ? THEN c.vector END
        FROM candidates r JOIN reading_blocks b ON b.path=r.path
        JOIN chunks c ON c.id=b.chunk WHERE b.role='reader'
        ORDER BY r.created,r.path,c.rowid
    """, (vectors,))
    previous = None
    for path, session, version, created, body, raw in rows:
        if previous == path:
            continue
        text = prose(body)
        if not text:
            continue
        previous = path
        yield Question(path, session, version, created, text, vector(raw))


def thematic(conn, query, explicit, options, query_vector):
    reflection = options.get("reflection", False)
    marked = set(options.get("marks", []))
    preferred = set(options.get("preferred", []))
    # An explicit request to recover a past conversation can ask about a
    # partner's own words. A spontaneous suggestion needs a reader signal.
    scores = lexical(conn, query, explicit, reflection or not explicit)
    relevance = {path: (value, "提问含相关词" if reflection else "讨论含相关词")
                 for path, value in scores.items()}
    if marked or preferred or query_vector is not None:
        for q in questions(conn, query_vector is not None):
            score, reason = relevance.get(q.path, (0, ""))
            if query_vector is not None and q.embedding is not None:
                similarity = math.sumprod(query_vector, q.embedding)
                if similarity >= MIN_SIMILARITY:
                    score += similarity
                    reason = reason or "提问与主题相近"
            # A bookmark alone should not interrupt an unrelated everyday discussion.
            if q.session in preferred:
                relevance[q.path] = (1000 + score, "已选关联")
            elif score and q.session in marked:
                relevance[q.path] = (score + 1, "已标记，主题相关")
            elif score:
                relevance[q.path] = (score, reason)
    return {path: relevance[path][1] for path in sorted(relevance, key=lambda p: -relevance[p][0])}


def sample_across_time(items):
    # Bound pairwise work and avoid a first/last-year cutoff for long histories.
    if len(items) <= MAX_COMPARISONS_POOL:
        return items
    return [items[i * (len(items)-1) // (MAX_COMPARISONS_POOL-1)] for i in range(MAX_COMPARISONS_POOL)]


def open_review(conn, options, vectors):
    preferred = set(options.get("preferred", []))
    marked = set(options.get("marks", []))
    choices = {}
    for q in questions(conn, vectors):
        pinned = q.session in preferred or q.session in marked
        if not pinned and len(q.text) < 6:
            continue
        # A summary, partner response, quoted passage, or a repeated turn in
        # one thread must not count as an independent reader observation.
        priority = (bool(QUESTION.search(q.text)), q.embedding is not None)
        if q.session not in choices or priority > choices[q.session][0]:
            choices[q.session] = (priority, q)
    items = sorted((q for _, q in choices.values()), key=lambda q: (q.created, q.path))
    selected = {}
    for q in items:
        if q.session in preferred:
            selected[q.path] = "已选关联"

    unique = {}
    for q in items:
        if q.embedding is not None:
            unique.setdefault(re.sub(r"\W+", "", q.text.casefold()), q)
    best = None
    for a, b in combinations(sample_across_time(list(unique.values())), 2):
        similarity = math.sumprod(a.embedding, b.embedding)
        if similarity < MIN_SIMILARITY:
            continue
        # Path and book title are part of the existing document embeddings.
        # Prefer comparisons across books, especially across different years.
        cross = a.version != b.version
        years = a.created[:4] != b.created[:4]
        pinned = a.session in marked or b.session in marked
        score = (a.session in preferred or b.session in preferred,
                 similarity + 0.08 * cross + 0.04 * years + 0.03 * pinned)
        if best is None or score > best[0]:
            best = score, a, b
    if best:
        _, a, b = best
        kind = "跨年提问相近" if a.created[:4] != b.created[:4] else "不同讨论的提问相近"
        for q in (a, b):
            selected.setdefault(q.path, "读者已标记" if q.session in marked else kind)
    for q in items:
        if q.session in marked:
            selected.setdefault(q.path, "读者已标记")
    if best:
        # A later observation may be a useful counterexample, but only if
        # there is independent support for comparing it to the first pair.
        additional = []
        for q in unique.values():
            if q.path in selected:
                continue
            similarity = max(math.sumprod(a.embedding, q.embedding), math.sumprod(b.embedding, q.embedding))
            if similarity >= MIN_SIMILARITY:
                # When either book's title might be driving the comparison,
                # leave room for an independent observation in another book.
                new_book = q.version not in (a.version, b.version)
                additional.append(((new_book, similarity, q.created), q))
        if additional:
            _, q = max(additional, key=lambda row: row[0])
            selected[q.path] = "可对照的另一场讨论"
    if not best and not selected and not options.get("priority"):
        for path in comparisons(items):
            selected[path] = "有待对照的读者选择"
    for q in items:
        if QUESTION.search(q.text):
            selected.setdefault(q.path, "可单独回看的提问")
    return selected


def discover(conn, query, explicit, options, indexed_vectors, query_vector=None):
    filter_lookups(conn, query, options)
    # Priority identifies a specific reader observation, never raw history.
    # Earlier turns in the same thread must not displace the matching round.
    selected = {}
    for ref in options.get("priority", []):
        row = conn.execute("SELECT path FROM candidates WHERE session=? AND number=?",
                           (ref["session"], ref["round"])).fetchone()
        if row:
            selected[row[0]] = "研究线索待核对"
    ranked = (thematic(conn, query, explicit, options, query_vector) if query.strip()
              else open_review(conn, options, indexed_vectors))
    for path, reason in ranked.items():
        selected.setdefault(path, reason)
    return selected
