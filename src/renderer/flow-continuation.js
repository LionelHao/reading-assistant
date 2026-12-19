import { createContinuation } from './reading-continuation.js';
import { spreadTable } from './spread-position.js';

// 排版索引还计算图片，标注索引只计算正文。用字符的实际栏位判断页界，不混用两套偏移。
export function createFlowContinuation({ marks, pageOf, lastPage, ...options }) {
  function page(range) {
    const rect = (spreadTable(range) ?? range).getClientRects()[0];
    return rect && pageOf(rect) + 1;
  }

  return createContinuation({
    ...options,
    prepare({ start, end, scroll }) {
      const index = marks.flowIndex();
      const last = lastPage();
      if (!index || !last || !end || page(index.range(end - 1, end)) !== last) return;
      if (page(index.range(start, start + 1)) !== last) return;
      const nextText = /\S/gu;
      nextText.lastIndex = end;
      const from = nextText.exec(index.text)?.index;
      if (from === undefined || page(index.range(from, from + 1)) !== last + 1) return;
      return { page: last, next: last + 1, start, scroll, from, length: from - start };
    },
    target({ from, next }) {
      const index = marks.flowIndex();
      if (index && page(index.range(from, from + 1)) === next) return { index, from, surface: options.paper };
    },
    accepts(index, point, event, next) {
      const at = index.offset(point.offsetNode, point.offset);
      // 同一个段落可能横跨多栏。容器的包围盒也包含栏间空白，只接受字符附近的落点。
      for (const offset of [at - 1, at]) {
        const range = index.range(offset, offset + 1);
        if (!range || page(range) !== next) continue;
        const rect = range.getBoundingClientRect();
        if (
          event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top &&
          event.clientY <= rect.bottom
        )
          return rect;
      }
    },
    anchor({ first, end, index }) {
      const { start, scroll } = first;
      return {
        page: null,
        start,
        end,
        scroll,
        text: index.text.slice(start, end),
        sourcePrefix: index.text.slice(Math.max(0, start - 380), start),
        sourceSuffix: index.text.slice(end, end + 380),
      };
    },
  });
}
