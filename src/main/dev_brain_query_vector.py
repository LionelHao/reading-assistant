"""Encode only the new, permitted query. Never send stored text to a model here."""
from array import array
from contextlib import closing
from http.client import HTTPConnection, HTTPException
import json
import math
import re
from time import monotonic

MODEL = "bge-m3:latest"
LIMIT = 128 * 1024


def request(route, deadline, body=None):
    # The host also bounds the full discovery worker. A slow local model must
    # leave room for lexical discovery. No proxy, redirect handling or retries.
    remaining = deadline - monotonic()
    if remaining <= 0:
        raise TimeoutError
    with closing(HTTPConnection("127.0.0.1", 11434, timeout=remaining)) as conn:
        conn.request("POST" if body else "GET", "/api/" + route,
                     body=json.dumps(body) if body else None,
                     headers={"Content-Type": "application/json"})
        with conn.getresponse() as response:
            if response.status != 200:
                raise ValueError("Local model unavailable")
            raw = response.read(LIMIT + 1)
            if len(raw) > LIMIT:
                raise ValueError("Local response too large")
    result = json.loads(raw)
    if not isinstance(result, dict):
        raise ValueError("Invalid local response")
    return result


def check_model(digest, deadline):
    models = request("tags", deadline).get("models")
    if (not isinstance(models, list) or
            [m.get("digest") for m in models if isinstance(m, dict) and m.get("name") == MODEL] != [digest]):
        raise ValueError("Local model changed")


def local_query(query, digest):
    if not re.fullmatch(r"(?:sha256:)?[a-f0-9]{64}", digest):
        return None
    deadline = monotonic() + 0.7
    try:
        check_model(digest, deadline)
        result = request("embed", deadline, {"model": MODEL, "input": [query], "truncate": False})
        embeddings = result.get("embeddings")
        if result.get("model") != MODEL or not isinstance(embeddings, list) or len(embeddings) != 1:
            return None
        values = embeddings[0]
        if (not isinstance(values, list) or len(values) != 1024
                or not all(type(v) in (int, float) and math.isfinite(v) for v in values)):
            return None
        norm = math.hypot(*values)
        if not math.isfinite(norm) or norm == 0:
            return None
        check_model(digest, deadline)
        return array("f", (v / norm for v in values))
    except (OSError, ValueError, HTTPException, OverflowError, RecursionError):
        # Missing or incompatible local embeddings retain the lexical route.
        return None
