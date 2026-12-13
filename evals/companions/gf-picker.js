import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { roster } from '../../src/main/ai/prompts/companions.ts';
import { createCompanionPicker } from '../../src/renderer/companion-picker.js';

const html = readFileSync(new URL('../../src/renderer/index.html', import.meta.url), 'utf8');

// Exercise the desktop picker synchronously. Restore the previous global
// before any asynchronous planner, speaker or storage operation.
export function choose(c, h) {
  const dom = new JSDOM(html);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const { document } = dom.window;
  const query = (s) => document.querySelector(s);
  try {
    globalThis.document = document;
    const prompt = query('#discussion-question');
    const picker = createCompanionPicker(prompt);
    picker.restore({ profiles: roster, preferences: structuredClone(h.prefs) }, []);
    const forInvite = c.mode === '邀请';
    const targets = forInvite ? { ids: ['boyuan'], mode: 'independent' } : h.params;
    if (c.family === 'G1') {
      h.check(
        'intent',
        '新讨论框按设置显示知行',
        true,
        !query('#companion-picker').hidden &&
          query('#companion-switch').textContent.includes('知行') &&
          picker.request()?.ids[0] === 'zhixing',
      );
    }
    if (c.id !== 'G01') {
      for (const [i, id] of targets.ids.entries()) {
        query(i ? '#companion-add' : '#companion-switch').click();
        query('#companion-options [data-partner-id="' + id + '"]').click();
      }
    }
    if (targets.mode === 'exchange') query('#companion-exchange').click();
    prompt.value = c.steps[0];
    prompt.dispatchEvent(new dom.window.InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    const actual = picker.request();
    h.check('intent', '输入框实际提交的人选与讨论方式', targets, actual);
    h.event('picker', { ids: actual?.ids, mode: actual?.mode });
    return actual;
  } finally {
    dom.window.close();
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else delete globalThis.document;
  }
}
