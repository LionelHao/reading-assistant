import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createLibrary } from '../../src/main/library.js';
import { createDiscussionStore } from '../../src/main/discussion-store.js';
import { createCloudShelf } from '../../src/main/icloud-shelf.js';
import { createPortableRag } from '../../src/main/portable-rag.js';
const [phase, root] = process.argv.slice(2);
const lib = createLibrary(join(root,'library')), store = createDiscussionStore(join(root,'discussions'));
const portable=createPortableRag(lib,{
  snapshotVersion:async ()=>'fixture-1',
  exportSnapshot:async ()=>({revision:'fixture-1',rows:[{kind:'project',path:'10-Projects/Observatory/notes.md',
    locator:'L9-L11',url:'https://github.com/example/fixture/blob/abc/notes.md#L9-L11',
    title:'望远镜维护',text:'望远镜校准使用天狼星。'}]})
});
const cloud = join(root,'cloud'), shelf = createCloudShelf(cloud,lib,store,()=>{},portable);
if (phase === 'seed') {
  await mkdir(cloud);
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
  const history=await store.create(article.id,webAnchor);
  await store.update(history.id,s=>s.turns.push({id:crypto.randomUUID(),createdAt:new Date().toISOString(),state:'complete',
    question:'网页讨论',reply:'在第二段 [1]',sources:[{kind:'library',document:article.id,title:article.title,number:1,...webAnchor}]}));
  const anchor={text:'第一段原文。',page:null,start:0,end:6};
  const s=await store.create(item.id,anchor);
  await store.update(s.id, doc=>doc.turns.push({id:crypto.randomUUID(),createdAt:new Date().toISOString(),
    question:'桌面问题',reply:'回答 [1]',state:'complete',sources:[{kind:'library',document:item.id,title:item.title,number:1,...anchor}]}));
  await shelf.refresh(); await shelf.refresh();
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
  const s=(await store.all()).find(s=>s.turns.some(t=>t.question==='来自手机的测试问题'));
  assert.equal(s.turns.length,1);
  assert.equal(s.turns[0].sources[0].page,1);
  assert.notEqual(s.turns[0].sources[0].document,s.document);
  assert.ok(s.turns[0].sources[0].text.includes('石桥') || s.turns[0].sources[0].text.includes('⽯桥'));
  const webSession=(await store.all()).find(row=>row.turns.some(t=>t.question==='来自手机的文章讨论'));
  assert.ok(webSession && webSession.turns[0].sources[0].document===webSession.document);
  assert.equal(webSession.turns[0].sources[0].text,'第二段，石桥。');
  await store.remove(s.id);
  await createCloudShelf(cloud,lib,store).refresh();
  assert.ok(!(await store.all()).some(a=>a.id===s.id));
  assert.equal((await readdir(join(cloud,'books-v1'))).filter(n=>/^[0-9a-f]{64}$/.test(n)).length,3);
  console.log('PASS desktop catalog, exclusions, phone-only isolation, bidirectional discussions, replay and local removal');
}
