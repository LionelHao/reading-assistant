import { writeEpub } from '../../scripts/fixtures/epub.js';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createLibrary } from '../../src/main/library.js';
import { createDiscussionStore } from '../../src/main/discussion-store.js';
import { createCloudShelf } from '../../src/main/icloud-shelf.js';
import { createPortableRag } from '../../src/main/portable-rag.js';
import { speechTranscript } from '../../src/main/domain/companions.ts';
const [phase, root] = process.argv.slice(2);
const lib = createLibrary(join(root,'library')), store = createDiscussionStore(join(root,'discussions'));
const portable=createPortableRag(lib,{
  snapshotVersion:async ()=>'fixture-1',
  exportSnapshot:async ()=>({revision:'fixture-1',rows:[{kind:'project',path:'10-Projects/Observatory/notes.md',
    locator:'L9-L11',url:'https://github.com/example/fixture/blob/abc/notes.md#L9-L11',
    title:'望远镜维护',text:'望远镜校准使用天狼星。'}]})
});
const cloud = join(root,'cloud'), shelf = createCloudShelf(cloud,lib,store,()=>{},portable);

// The v1 reader consumes one signed answer per round. Only the originating
// desktop owns the speaker records, profile versions and response links.
async function checkCompanionRound() {
  const matches = (await store.all()).flatMap(session => session.turns
    .filter(turn => turn.question === '网页讨论')
    .map(turn => ({ session, turn })));
  assert.equal(matches.length, 1);
  const [{ session, turn }] = matches;
  const dir = join(cloud, 'books-v1', session.document);
  const events = [];
  for (const file of await readdir(dir)) {
    if (!/^[a-f0-9-]{36}\.json$/u.test(file)) continue;
    const event = JSON.parse(await readFile(join(dir, file), 'utf8'));
    if (event.session === session.id) events.push(event);
  }
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.version, 1);
  assert.equal(event.author, 'mac');
  assert.equal(event.turn.id, turn.id);
  assert.equal(event.turn.question, turn.question);
  assert.equal(event.turn.reply, '**砚秋**\n\n在第二段 [1]。\n\n**求真**\n\n观测来源见 [4]。');
  assert.equal(event.turn.reply, speechTranscript(turn.speeches));
  assert.deepEqual(event.turn.sources.map(s => [s.number, s.kind]), [[1, 'library'], [4, 'web']]);
  assert.equal(event.turn.sources[1].contentHash, 'a'.repeat(64));
  assert.deepEqual(Object.keys(event.turn).sort(), ['createdAt', 'id', 'question', 'reply', 'sources', 'state']);
  assert.deepEqual(turn.speeches.map(s => [s.partnerId, s.name, s.version, s.state]),
    [['yanqiu', '砚秋', 1, 'complete'], ['qiuzhen', '求真', 2, 'complete']]);
  assert.equal(new Set(turn.speeches.map(s => s.id)).size, 2);
}
if (phase === 'seed') {
  await mkdir(cloud);
  const epub = join(root, '林间小径.epub');
  await writeEpub(epub, {
    'OPS/edition': crypto.randomUUID(),
    'OPS/b.xhtml': '<html><body><pre><code>if ok:<br/>    return 1</code></pre><h2>黄昏</h2><p>云雀归巢。</p></body></html>',
  });
  const {item:novel} = await lib.addFile(epub);
  await store.create(novel.id, {scope:'selection', text:'清晨', start:0, end:2, highlighted:true});
  const excerpt = {scope:'selection', text:'一片银杏叶。', start:4, end:10};
  const previous = await store.create(novel.id, excerpt);
  await store.update(previous.id, row=>row.turns.push({id:crypto.randomUUID(),createdAt:new Date().toISOString(),
    state:'complete',question:'EPUB 问题',reply:'银杏叶',sources:[]}));
  const file = join(root,'跨端书.txt'), other = join(root,'排除.txt');
  await writeFile(file,'第一段原文。' + crypto.randomUUID());
  await writeFile(other,'仅供本地保留。' + crypto.randomUUID());
  const {item} = await lib.addFile(file), blocked = (await lib.addFile(other)).item;
  const excluded = join(cloud,'books-v1','excluded'); await mkdir(excluded,{recursive:true});
  await writeFile(join(excluded,blocked.id+'.json'),'{}');
  const p = join(root,'普通文件.pdf');
  const pdf = await readFile(new URL('../../src/shared/cloud-pilot/云盘试读.pdf',import.meta.url));
  await writeFile(p,Buffer.concat([pdf,Buffer.from('\n%'+crypto.randomUUID())]));
  await lib.addFile(p);
  const webText = '开头。第二段，石桥。';
  const {item:article} = await lib.addArticle({title:'离线网页',source:'https://example.org/article',finalUrl:'https://example.org/article',
    byline:'作者',text:webText,html:'<p>开头。</p><p>第二段，<strong>石桥。</strong></p><img alt="图" src="data:image/png;base64,AA==">'});
  const webAnchor={scope:'selection',text:'第二段，石桥。',start:3,end:webText.length};
  const onlineQuote = '公开观测站示例摘录。';
  const onlineReference = {kind:'web', number:4, title:'示例观测站', url:'https://example.org/observation',
    text:onlineQuote, retrievedAt:'2026-12-10T12:00:00.000Z', contentHash:'a'.repeat(64),
    sourceStart:5, sourceEnd:5+onlineQuote.length};
  const history=await store.create(article.id,webAnchor);
  const speeches = [
    { id:crypto.randomUUID(), partnerId:'yanqiu', name:'砚秋', version:1, phase:'first', state:'complete', text:'在第二段 [1]。' },
    { id:crypto.randomUUID(), partnerId:'qiuzhen', name:'求真', version:2, phase:'first', state:'complete', text:'观测来源见 [4]。' },
  ];
  await store.update(history.id,s=>s.turns.push({id:crypto.randomUUID(),createdAt:new Date().toISOString(),state:'complete',
    question:'网页讨论',speeches,reply:speechTranscript(speeches),sources:[
      {kind:'library',document:article.id,title:article.title,number:1,...webAnchor},onlineReference]}));
  const anchor={text:'第一段原文。',page:null,start:0,end:6};
  const s=await store.create(item.id,anchor);
  await store.update(s.id, doc=>doc.turns.push({id:crypto.randomUUID(),createdAt:new Date().toISOString(),
    question:'桌面问题',reply:'回答 [1]',state:'complete',sources:[{kind:'library',document:item.id,title:item.title,number:1,...anchor}]}));
  await shelf.refresh(); await shelf.refresh();
  await checkCompanionRound();
  const questions=['其他书有没有提到石桥？','在项目知识库查找望远镜校准','哪些文章提到了石桥？',
    '仅依据当前文章，判断是否需要知识库支持','只看选区，对照书架和项目笔记解释一下',
    '仅在项目知识库查找书架提到的望远镜校准','只查书架，知识库里提到的石桥在哪？',
    '只解释这段选中的原文','只解释这段所选原文'];
  const expected=[];
  for(const question of questions) {
    const result=await portable.prepare({question,document:item.id,title:item.title,
      anchor:{...anchor,scope:'selection',sourceStart:0,pilotCitation:true}});
    assert.ok(result.sources.length);
    expected.push({question,messages:result.messages,prompt:result.prompt,sources:result.sources});
  }
  await writeFile(join(root,'expected.json'),JSON.stringify(expected));
  const manifest=JSON.parse(await readFile(join(cloud,'books-v1','catalog.json')));
  assert.equal(manifest.books.length,3);assert.ok(!manifest.books.some(b=>b.id===blocked.id));
} else {
  assert.equal((await shelf.refresh()).changed,true);
  const restarted=createCloudShelf(cloud,lib,store);
  assert.equal((await restarted.refresh()).changed,false);
  await checkCompanionRound();
  const s=(await store.all()).find(s=>s.turns.some(t=>t.question==='来自手机的测试问题'));
  assert.equal(s.turns.length,1);
  const turns=(await store.all()).flatMap(session=>session.turns);
  const tablet=turns.filter(turn=>turn.question==='来自平板的测试问题');
  assert.equal(tablet.length,1);
  assert.equal(tablet[0].pilotAuthor,'iphone');
  assert.equal(tablet[0].sources[0].text,'第一段原文。');
  assert.equal(tablet[0].sources[0].start,0);
  assert.equal(tablet[0].sources[0].end,6);
  assert.equal(turns.some(turn=>turn.question==='平板私有轮次'),false);
  assert.equal(s.turns[0].sources[0].page,1);
  assert.notEqual(s.turns[0].sources[0].document,s.document);
  assert.ok(s.turns[0].sources[0].text.includes('石桥') || s.turns[0].sources[0].text.includes('⽯桥'));
  const webSession=(await store.all()).find(row=>row.turns.some(t=>t.question==='来自手机的文章讨论'));
  assert.ok(webSession && webSession.turns[0].sources[0].document===webSession.document);
  assert.equal(webSession.turns[0].sources[0].text,'第二段，石桥。');
  const ref=webSession.turns[0].sources.find(source=>source.number===4);
  assert.equal(ref.kind,'web');assert.equal(ref.url,'https://example.org/observation');
  assert.equal(ref.text,'公开观测站示例摘录。');assert.equal(ref.sourceStart,5);
  const originalTurn=turns.find(t=>t.question==='网页讨论');
  assert.equal(originalTurn.sources.find(source=>source.number===4).contentHash,'a'.repeat(64));
  await store.remove(s.id);
  await createCloudShelf(cloud,lib,store).refresh();
  assert.ok(!(await store.all()).some(a=>a.id===s.id));
  assert.equal((await readdir(join(cloud,'books-v1'))).filter(n=>/^[0-9a-f]{64}$/.test(n)).length,4);
  console.log('PASS Mac, phone and tablet discussions, exclusions, private isolation, replay and local removal');
}
