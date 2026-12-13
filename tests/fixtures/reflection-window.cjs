const { app, BrowserWindow, session } = require('electron');
const { join, resolve, sep } = require('node:path');
const { fileURLToPath } = require('node:url');
const root = process.env.REFLECTION_FIXTURE;
const out = process.env.REFLECTION_OUTPUT;
const fs = require('node:fs');
const assert = require('node:assert/strict');
assert.ok(root && out && resolve(__dirname, '../..') === root);
for (const dir of ['home', 'appData', 'userData', 'sessionData', 'temp', 'logs', 'crashDumps']) {
  const path = join(root, dir);
  fs.mkdirSync(path, { recursive: true });
  app.setPath(dir, path);
}
app.dock?.hide();
const external = [];
require('node:net').Socket.prototype.connect = () => {
  external.push('socket');
  throw Error('blocked');
};
globalThis.fetch = () => {
  external.push('fetch');
  throw Error('offline');
};
app
  .whenReady()
  .then(async () => {
    session.defaultSession.webRequest.onBeforeRequest((details, cb) => {
      const url = new URL(details.url);
      const ok = url.protocol === 'file:' && fileURLToPath(url).startsWith(root + sep);
      if (!ok) external.push(url.protocol);
      cb({ cancel: !ok });
    });
    const win = new BrowserWindow({
      width: 1280,
      height: 860,
      useContentSize: true,
      show: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    const w = win.webContents;
    w.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.on('console-message', (event) => {
      if (event.level === 'error') external.push('console error');
    });
    const run = (js) => w.executeJavaScript(js);
    const tick = () =>
      run('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))');
    const capture = async (name) => {
      await tick();
      const selectors =
        name === 'deletion'
          ? '#delete-discussion-dialog, #reflection-impact'
          : '#reflection-content, .reflection-main, #reflection-nav, #reflection-dialog';
      const checks = await run(
        `[...document.querySelectorAll(${JSON.stringify(selectors)})].map(n=>[n.id,n.clientWidth,n.scrollWidth,n.clientHeight,n.scrollHeight])`,
      );
      assert.equal(checks.length, selectors.split(',').length);
      console.log(name, JSON.stringify(checks));
      if (name === 'compose' || name === 'narrow') {
        assert.ok(
          await run(
            "document.querySelector('#reflection-start').getBoundingClientRect().bottom <= document.querySelector('.reflection-main').getBoundingClientRect().bottom",
          ),
        );
      }
      for (const [, width, scrollWidth, height] of checks) {
        assert.ok(width > 0 && height > 0);
        assert.ok(width >= scrollWidth - 1);
      }
      const image = await w.capturePage();
      assert.ok(!image.isEmpty());
      fs.writeFileSync(join(out, name + '.png'), image.resize({ width: win.getContentSize()[0] }).toPNG(), {
        flag: 'wx',
        mode: 0o600,
      });
    };
    const click = async (selector) => {
      await run('document.querySelector(' + JSON.stringify(selector) + ').click();void 0');
      await tick();
    };
    const captureViewpoints = async (name, previousReads) => {
      assert.equal(await run('window.viewpointReadCount()'), previousReads);
      await click('#reflection-nav [data-view=viewpoints]');
      assert.equal(await run('window.viewpointReadCount()'), previousReads + 1);
      const cards = '#viewpoints-list details[data-viewpoint]';
      assert.equal(await run(`document.querySelectorAll('${cards}').length`), 3);
      await click(cards + ' summary');
      const first = await run(`document.querySelector('${cards}[open]').innerText`);
      assert.match(first, /两种解释让我重新看了一遍画/);
      assert.match(first, /那只手紧紧攥着绳子/);
      assert.match(first, /观看之道/);
      assert.match(first, /回到原文/);
      assert.ok(
        await run(`[...document.querySelectorAll('#reflection-nav button, #viewpoints-list details[open] button')]
        .every(button => {
          const rect = button.getBoundingClientRect();
          return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
        })`),
      );
      await capture(name);
    };
    await win.loadFile(join(root, 'src/renderer/index.html'));
    await tick();
    await click('#open-reflection');
    assert.equal(await run('document.querySelector("#reflection-dialog").open'), true);
    await click('#reflection-partners label:nth-child(2) input');
    await run(
      `document.querySelector("#reflection-from").value="2022-01-01"; document.querySelector("#reflection-to").value="2025-12-31";void 0`,
    );
    await click('#reflection-exchange');
    await capture('compose');
    await click('#reflection-start');
    await click('#reflection-offer label:nth-child(1) input');
    await click('#reflection-offer label:nth-child(3) input');
    assert.equal(await run('document.querySelector("#reflection-approve").disabled'), false);
    await capture('consent');
    await click('#reflection-approve');
    await capture('review');
    await click('#reflection-content .reflection-actions .primary');
    assert.equal(await run('document.querySelector("#reflection-topic").value'), '');
    assert.equal(await run('document.querySelectorAll("#reflection-directions button").length'), 2);
    await click('#reflection-directions button');
    assert.match(await run('document.querySelector("#reflection-topic").value'), /哪一次看画/);
    await capture('directions');
    await click('[data-view=questions]');
    await click('.reflection-entry');
    await capture('question');
    await captureViewpoints('viewpoints', 0);
    win.setContentSize(640, 780);
    await tick();
    await click('[data-view=new]');
    await capture('narrow');
    await click('#reflection-close');
    await click('#open-discussion');
    await click('#discussion-reflection');
    assert.equal(await run('document.querySelector("#reflection-dialog").open'), true);
    assert.equal(await run('innerWidth'), 640);
    await captureViewpoints('viewpoints-narrow', 1);
    await click('#reflection-close');
    await click('#delete-discussion');
    assert.equal(await run('document.querySelector("#reflection-impact input").checked'), false);
    await capture('deletion');
    await click('#cancel-delete-discussion');
    assert.equal(await run('window.checkCalls()'), true);
    assert.equal(external.length, 0);
    console.log('两处入口、分场选择与隔离网络验证通过。');
    win.destroy();
    app.exit(0);
  })
  .catch((err) => {
    console.error(err.message.slice(0, 256));
    app.exit(1);
  });
