import { writeFileSync } from 'node:fs';
import { capture } from './capture.js';
import { fingerprint } from '../companions/dataset.js';

const p = await capture();
const sha = fingerprint(p);
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
<title>阅读伙伴 · 本轮外发预览</title>
<style>body{font:16px/1.7 system-ui;background:#f7f6f0;color:#233632;max-width:960px;margin:auto;padding:4vw}h1{font:700 1.75rem serif}input,select{padding:.5rem;max-width:50vw;font-size:inherit}details{background:white;border-radius:8px;padding:.75rem;margin:.6rem 0}summary{cursor:pointer;color:#15604e;font-weight:600}pre,code{overflow-wrap:anywhere;white-space:pre-wrap;font:14px/1.65 monospace}small{color:#566}</style>
<h1>阅读伙伴 · 本轮外发预览</h1>
<p>DeepSeek · deepseek-flash · POST ${p.endpoint}。每条只发送下方展开的 JSON 正文。合成题，固定角色提示、合成前文、选段、模拟书架或网页证据与模拟获准的旧讨论。真实规划和发言单独测，后续轮次使用预设前文。相同输入只发一次。</p>
<p>96 题中的 W04 不调用模型，G08、F05、F06 仅保留规划。无真实个人库、搜索、同步或追踪。一个版本，串行，无重试。每次预留输入 12,000 token，输出上限 1,024 token。按每百万输入 2 元、输出 8 元预留，共 ${(p.requests.length * 0.032192).toFixed(6)} 元，整轮预算上限 6 元。</p>
<small>清单 SHA-256 <code>${sha}</code></small><p><input placeholder="题号或正文" aria-label="搜索"><select aria-label="阶段"><option value="">全部</option><option value="intent">规划</option><option value="reply">发言</option></select> <span></span></p>
<main></main><script id="manifest" type="application/json">${JSON.stringify(p).replaceAll('<', '\\u003c')}</script>
<script>
const $=s=>document.querySelector(s), requests=JSON.parse($('#manifest').textContent).requests;
function show(){
const q=$('input').value.trim().toLowerCase(), phase=$('select').value;
const m=$('main');m.replaceChildren();
requests.forEach(({refs,body},i)=>{
const label=(i+1)+' · '+refs.map(r=>r.id+' '+(r.phase==='reply'?'发言':'规划')+(r.index+1)).join('、');
if(phase&&refs[0].phase!==phase||q&&!(label+JSON.stringify(body)).toLowerCase().includes(q))return;
const d=document.createElement('details'),s=document.createElement('summary'),b=document.createElement('pre');
s.textContent=label;b.textContent=JSON.stringify(body,null,2);
d.append(s,b);m.append(d);
});$('span').textContent=m.children.length+' / '+requests.length+' 条'}
$('input').oninput=$('select').onchange=show;show()
</script></html>`;
writeFileSync(process.argv[2], html, { flag: 'wx' });
console.log(sha, p.requests.length);
