import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';

export async function writeEpub(path, overrides = {}) {
  const zip = new ZipFile();
  const entries = {
    mimetype: 'application/epub+zip',
    'META-INF/container.xml':
      '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
    'OPS/book.opf': `<package version="3.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <metadata><dc:title>林间小径</dc:title><dc:creator>林青</dc:creator></metadata>
      <manifest>
      ${overrides['OPS/cover.jpg'] ? '<item id="art" href="cover.jpg" media-type="image/jpeg" properties="cover-image"/>' : ''}
      <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
      <item id="a" href="text/a%201.xhtml" media-type="application/xhtml+xml"/></manifest>
      <spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
    'OPS/b.xhtml': '<html><head><title>黄昏</title></head><body><p>黄昏</p><p>云雀归巢。</p></body></html>',
    'OPS/text/a 1.xhtml': `<html><head><title>清晨</title></head><body>
      <h1>清晨</h1><script>fetch('https://invalid.example/')</script><style>p { color: red; }</style>
      <p>一片<strong>银杏</strong>\u200b\u200d\u200c\u200b叶。</p><p hidden="">不可见</p>
      <img src="../leaf.png" alt="落叶"/><img src="https://invalid.example/tracker.png"/>
      <p>林间 &amp; 溪流</p></body></html>`,
    'OPS/leaf.png': Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN2QAAAAASUVORK5CYII=',
      'base64',
    ),
    ...overrides,
  };
  for (const [name, value] of Object.entries(entries)) {
    if (value !== null) zip.addBuffer(Buffer.from(value), name, { compress: name !== 'mimetype' });
  }
  const finished = pipeline(zip.outputStream, createWriteStream(path));
  zip.end();
  await finished;
}
