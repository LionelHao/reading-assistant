const hidden = '[REDACTED]';
const unsafe = new Set(['__proto__', 'constructor', 'prototype', 'toJSON']);

// These are fixed protocol labels. A short local API key such as "tool" must
// not destroy tool_call_id, the role "tool", or usage counters.
const wireKeys = new Set(
  [
    'project model messages message role content tools tool_choice tool_calls tool_call_id type function id name arguments',
    'stream stream_options include_usage thinking stop refusal reasoning_content choices index finish_reason',
    'usage usage_metadata prompt_tokens completion_tokens input_tokens output_tokens total_tokens input_token_details cache_read',
    'description parameters properties required additionalProperties enum items strict',
  ]
    .join(' ')
    .split(' '),
);

function protocolValue(key: string, value: unknown) {
  if (typeof value !== 'string') return false;
  if (key === 'role') return /^(?:assistant|tool|user|system|developer)$/u.test(value);
  if (key === 'type')
    return /^(?:function|object|string|number|integer|boolean|array|null|text|enabled|disabled)$/u.test(
      value,
    );
  if (key === 'tool_choice') return /^(?:auto|none|required)$/u.test(value);
  return key === 'finish_reason' && /^(?:stop|length|tool_calls|error|aborted|content_filter)$/u.test(value);
}

// Match credential fields, not usage fields such as prompt_tokens or max_tokens.
function sensitive(name: string) {
  const key = name.toLowerCase().replace(/[-_.\s]/gu, '');
  return (
    /(?:authorization|apikey|accesskey(?:id)?|privatekey|signingkey|secret(?:key)?|password|passwd|passphrase|credentials?|cookies?|token)$/u.test(
      key,
    ) ||
    /^(?:key|pwd|auth|bearer|sessionid|headers|requestheaders|responseheaders|error|errors|errormessage|rawerror|exception|cause|stack|stacktrace|traceback)$/u.test(
      key,
    )
  );
}

function sensitiveQuery(key: string) {
  try {
    key = decodeURIComponent(key.replaceAll('+', ' '));
  } catch {
    // Malformed parameter names cannot be classified safely.
    return true;
  }
  return (
    sensitive(key) ||
    /^(?:auth|code|sig|signature|session|x-(?:amz|goog)-(?:credential|signature))$/iu.test(key)
  );
}

// Match labels separately so a harmless outer label (e.g. "example: api_key=…")
// cannot swallow the credential assignment. Only consume a value after a match.
function scrubAssignments(text: string) {
  const labels = /(?<![\w.?&#-])(["']?)([\w.-]{1,96})\1[ \t]{0,24}[:=][ \t]{0,24}/gu;
  const value = /"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s,;}"'&{\[]+/uy;
  const parts: string[] = [];
  let offset = 0;
  for (const item of text.matchAll(labels)) {
    if (item.index < offset || !sensitive(item[2])) continue;
    value.lastIndex = item.index + item[0].length;
    if (!value.test(text)) continue;
    parts.push(text.slice(offset, item.index), hidden);
    offset = value.lastIndex;
  }
  if (!offset) return text;
  parts.push(text.slice(offset));
  return parts.join('');
}

function scrubText(value: string, literals: readonly string[]) {
  let text = value;
  for (const literal of literals) text = text.replaceAll(literal, hidden);
  // Strip userinfo and sensitive query values without changing unrelated URL bytes.
  text = text
    .replace(/(\/\/)[^\s/?#<>"]+@/gu, '$1' + hidden + '@')
    .replace(/([?&#])([^\s=&#?"'<>]{1,128})=([^\s&#"'<>]*)/gu, (match, prefix: string, key: string) =>
      sensitiveQuery(key) ? prefix + key + '=' + hidden : match,
    )
    .replace(/\b(?:(?:set[-_]?)?cookie|(?:proxy[-_]?)?authorization)\s*[:=][^\r\n]*/giu, hidden)
    .replace(/\bbearer\s+(?:\[REDACTED\]|[^\s"'<>;,}\]]+)/giu, hidden)
    .replace(
      /(?<![\w-])(?:sk-[\w-]{6,}|lsv2_[\w-]+|gh[pousr]_[\w-]+|github_pat_[\w-]+|xox[baprs]-[\w-]+|AIza[\w-]{30,}|(?:AKIA|ASIA)[A-Z\d]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/gu,
      hidden,
    );
  return scrubAssignments(text);
}

// JSON.parse keeps the last duplicate property. Count delimiters outside
// quoted strings before returning the original bytes of a suspicious payload.
function fieldCount(json: string) {
  let count = 0;
  let quoted = false;
  for (let i = 0; i < json.length; i++) {
    if (quoted && json[i] === '\\') i++;
    else if (json[i] === '"') quoted = !quoted;
    else if (!quoted && json[i] === ':') count++;
  }
  return count;
}

// Messages can contain fenced or inline JSON mixed with prose. Walk braces
// once and respect JSON escapes so a quote or brace in a passage cannot split it.
function scrubFragments(text: string, clean: (part: string) => string) {
  let start = text.indexOf('{');
  if (start < 0) return text;
  const parts: string[] = [];
  let offset = 0,
    depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quoted && char === '\\') i++;
    else if (depth && char === '"') quoted = !quoted;
    else if (!quoted && char === '{') {
      if (depth++ === 0) start = i;
    } else if (!quoted && char === '}' && depth && --depth === 0) {
      if (start === 0 && i === text.length - 1) return text;
      parts.push(text.slice(offset, start), clean(text.slice(start, i + 1)));
      offset = i + 1;
    }
  }
  parts.push(text.slice(offset));
  return parts.join('');
}

function schemaField(value: unknown, declaration = false) {
  if (!value || typeof value !== 'object') return false;
  // Do not exempt credentials hidden in arbitrary objects or schema defaults.
  if (
    declaration &&
    Object.keys(value).some(
      (key) => !['type', 'title', 'description', 'format', 'minLength', 'maxLength'].includes(key),
    )
  )
    return false;
  const type: unknown = Object.getOwnPropertyDescriptor(value, 'type')?.value;
  return typeof type === 'string' && /^(?:string|number|integer|boolean|object|array|null)$/u.test(type);
}

// Only operate on the explicit JSON projection of an exchange. Never run getters,
// custom serializers or error formatting while building the outbound copy.
export function redactPayload(
  data: Record<string, unknown>,
  secrets: readonly string[],
): Record<string, unknown> {
  const literals = new Set<string>();
  const active = new WeakSet<object>();
  let remaining = 100_000;
  let chars = 16 * 1024 * 1024;
  let edits = 0;
  function redact() {
    edits++;
    return hidden;
  }
  function visit(value: unknown, depth: number, schemaProperties = false): unknown {
    if (--remaining < 0 || depth > 48) return redact();
    if (value === undefined) return null;
    if (typeof value === 'string') {
      chars -= value.length;
      if (chars < 0) return redact();
      const trimmed = value.trim();
      if (
        (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
        (trimmed.startsWith('"') && trimmed.endsWith('"'))
      ) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          // Incomplete model output is still text and must pass the same filters.
        }
        if (parsed !== undefined) {
          const before = edits;
          const clean = visit(parsed, depth + 1);
          // A duplicate JSON key can hide earlier bytes from JSON.parse.
          if (edits === before && scrubText(value, patterns) === value) return value;
          const serialized = JSON.stringify(clean);
          if (edits === before) {
            if (fieldCount(value) === fieldCount(serialized)) return value;
            edits++;
          }
          return serialized;
        }
      }
      const fragments = scrubFragments(value, (part) => {
        const result = visit(part, depth + 1);
        return typeof result === 'string' ? result : hidden;
      });
      const text = scrubText(fragments, patterns);
      if (text !== value) edits++;
      return text;
    }
    if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value !== 'object' || active.has(value)) return redact();
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (!array && proto !== Object.prototype && proto !== null) return redact();
    active.add(value);
    const output: Record<string, unknown> = {};
    const list: unknown[] = [];
    for (const key of Object.keys(value)) {
      chars -= key.length;
      if (--remaining < 0 || chars < 0) return redact();
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (
        !property ||
        !('value' in property) ||
        unsafe.has(key) ||
        (sensitive(key) && !(schemaProperties && schemaField(property.value, true))) ||
        (!wireKeys.has(key) && scrubText(key, patterns) !== key)
      ) {
        edits++;
        continue;
      }
      if (!array && property.value === undefined) continue;
      const child: unknown = protocolValue(key, property.value)
        ? property.value
        : visit(property.value, depth + 1, key === 'properties' && schemaField(value));
      if (array) list.push(child);
      else output[key] = child;
    }
    active.delete(value);
    return array ? list : output;
  }
  let patterns: string[] = [];
  try {
    for (const secret of secrets) {
      if (!secret) continue;
      literals.add(secret);
      literals.add(encodeURIComponent(secret));
      literals.add(new URLSearchParams({ secret }).toString().slice('secret='.length));
      literals.add(JSON.stringify(secret).slice(1, -1));
    }
    patterns = [...literals].sort((a, b) => b.length - a.length);
    const result = visit(data, 0);
    if (typeof result === 'object' && result !== null && !Array.isArray(result)) return { ...result };
  } catch {
    // A hostile proxy or malformed credential must not expose raw errors or data.
  }
  return {};
}
