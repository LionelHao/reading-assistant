// PDFKit and PDF.js may decode a CJK punctuation glyph as an ASCII dot.
// Keep punctuation positions and accept a match only when unique on its page.
export function foldPilotCitation(text) {
  return text.normalize('NFKC').replace(/\s+/gu, '').replace(/[,.。、]/gu, '.');
}
