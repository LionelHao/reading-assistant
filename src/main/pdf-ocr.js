import { childEnvironment } from './infrastructure/child-environment.ts';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./vision-ocr.jxa', import.meta.url));

/** Render the same rotated crop box as the reader. Keep only one page bitmap in memory. */
export async function recognizePage(pdf, page) {
  const size = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: Math.min(3, 3000 / Math.max(size.width, size.height)) });
  const factory = pdf.canvasFactory;
  const surface = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
  try {
    await page.render({ canvas: surface.canvas, viewport }).promise;
    const bitmap = await surface.canvas.encode('png');
    return await new Promise((resolve, reject) => {
      const child = execFile('/usr/bin/osascript', ['-l', 'JavaScript', script],
        { env: childEnvironment(), timeout: 90_000, maxBuffer: 4 * 1024 * 1024 }, (error, output) => {
          if (error) return reject(new Error('本机文字识别失败，请重试。', { cause: error }));
          try {
            resolve(JSON.parse(output));
          } catch (cause) {
            reject(new Error('无法读取本机文字识别结果。', { cause }));
          }
        });
      child.stdin.on('error', error => {
        if (error.code !== 'EPIPE') reject(error);
      });
      child.stdin.end(bitmap);
    });
  } finally {
    factory.destroy(surface);
  }
}
