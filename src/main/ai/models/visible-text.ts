// A provider can serialize a tool call into the content stream when tools are
// disabled. Hold partial delimiters across SSE frames. Never execute this text.
const openings = ['<｜｜DSML｜｜', '<||DSML||', '<｜DSML｜', '<|DSML|'];
export function visibleText() {
  let pending = '';
  let close = '';
  return (delta: string, end = false) => {
    pending += delta;
    let out = '';
    while (pending) {
      if (close) {
        const index = pending.indexOf(close);
        if (index < 0) {
          pending = pending.slice(1 - close.length);
          break;
        }
        pending = pending.slice(index + close.length);
        close = '';
        continue;
      }
      const start = pending.indexOf('<');
      if (start < 0) {
        out += pending;
        pending = '';
        break;
      }
      out += pending.slice(0, start);
      pending = pending.slice(start);
      if (!end && openings.some((prefix) => prefix.startsWith(pending))) break;
      const prefix = openings.find((token) => pending.startsWith(token));
      if (prefix) {
        const tag = pending.slice(prefix.length).trimStart();
        if (!end && !tag.includes('>') && tag.length < 128) break;
        const name = /^(function_calls|calls|invoke|parameter)\b/u.exec(tag)?.[1];
        if (name) {
          close = '</' + prefix.slice(1) + ' ' + name + '>';
          pending = pending.slice(prefix.length);
          continue;
        }
      }
      out += '<';
      pending = pending.slice(1);
    }
    return out;
  };
}
