/** 读取回复里的原文编号，兼容模型输出的全角方括号和数字。 */
export function citationNumbers(reply) {
  const markers = reply.normalize('NFKC').matchAll(/\[(\d+)\]|【(\d+)】/gu);
  return new Set(Array.from(markers, match => Number(match[1] ?? match[2])));
}
