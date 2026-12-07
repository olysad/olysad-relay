import fs from 'node:fs';
import path from 'node:path';
const ROOT=path.resolve(import.meta.dirname,'..');
const IDX=new Set(['docs/INDEX.md','docs/ref/schema.md','docs/ref/config.md','docs/ref/api.md']);
function walk(d,o=[]){for(const e of fs.readdirSync(d,{withFileTypes:true})){if(e.name.startsWith('.')||e.name==='node_modules')continue;const p=path.join(d,e.name);if(e.isDirectory())walk(p,o);else if(e.name.endsWith('.md'))o.push(p)}return o}
const files=[...walk(path.join(ROOT,'docs')),path.join(ROOT,'README.md')];
const rel=p=>path.relative(ROOT,p).split(path.sep).join('/');
const norm=t=>t.replace(/`+/g,'').replace(/\*\*/g,'').replace(/\[([^\]]*)\]\([^)]*\)/g,'$1');
const T=Object.fromEntries(files.map(f=>[f,norm(fs.readFileSync(f,'utf8'))]));
// 通用英文词黑名单：这些出现在多篇文档是正常的
const COMMON=new Set(('admin limit order check settings user_id orders status delete config error service model '+
'fetch stream usage relay_usage false true console pricing messages models table value data rows page list '+
'query post get put patch input output token tokens key keys value note title head body url path method '+
'relay_settings relay_message result request response client server index count total bytes size limit '+
'create update remove insert select where from join order_by sql text json array object field column '+
'route api host time date name type mode rate scope cache build test start stop run cli node npm pnpm '+
'filter action target detail level source state event handler callback promise async await try catch '+
'Authorization Content-Type Accept Content-Length').split(/\s+/));
// 只保留：带下划线/驼峰/全大写常量的"专有标识符"
function isProprietary(s){
  if(COMMON.has(s)||COMMON.has(s.toLowerCase()))return false;
  if(s.length<5)return false;
  return /_/.test(s) || /[a-z][A-Z]/.test(s) || /^[A-Z]{4,}$/.test(s);
}
const know=new Map();
for(const f of files){const b=fs.readFileSync(f,'utf8');
 for(const m of b.matchAll(/`([A-Za-z_][A-Za-z0-9_]{4,})`/g))if(isProprietary(m[1]))know.set(m[1],'标识符');
 for(const m of b.matchAll(/`([a-z0-9_]{3,}\.sql)`/g))know.set(m[1],'迁移');
 for(const m of b.matchAll(/([a-z_]+_usd|[a-z_]+_id)\b/g))if(isProprietary(m[1]))know.set(m[1],'列名');
 for(const s of b.split('\n')){const l=s.trim();if(!l||l.startsWith('```')||/^[|\s:-]+$/.test(l))continue;
  if(!/必须|不能|一律|禁止|只能|只有|先跑|为准|不得/.test(l))continue;
  const c=norm(l).replace(/^[|\s>#*_-]+/,'').trim();if(c.length<20||c.length>80)continue;know.set(c,'规定')}}
const res=[];
for(const [probe,kind] of know){
  const hits=files.filter(f=>T[f].includes(probe)).map(rel);
  if(hits.length<2)continue;
  const biz=hits.filter(h=>!IDX.has(h));
  res.push({probe,kind,biz:biz.length,hits});
}
res.sort((a,b)=>b.biz-a.biz);
const over=res.filter(r=>r.biz>3);
const byKind={};for(const r of res)byKind[r.kind]=byKind[r.kind]||{all:0,over:0};
for(const r of res){byKind[r.kind].all++;if(r.biz>3)byKind[r.kind].over++}
const rules=res.filter(r=>r.kind==='规定');
const rulesPass=rules.filter(r=>r.biz<=3).length;
const ids=res.filter(r=>r.kind!=='规定');
const idsOver=ids.filter(r=>r.biz>3).length;

console.log('\n=== 文档耦合度验收 ===');
console.log('口径（用户定档）：');
console.log('  · 规定类（规则/数字/结论）：业务文档 ≤ 3  —— 硬指标');
console.log('  · 标识符类（列名/表名/常量）：允许只改 docs/ref/，业务文档数仅供参考');
console.log('');
console.log(`【规定类】${rules.length} 条，达标 ${rulesPass} 条  ${rules.length&&rulesPass===rules.length?'✅ 通过':'❌ 未通过'}`);
for(const r of rules)if(r.biz>3)console.log(`   ❌ [${r.biz}] ${r.probe.slice(0,60)}\n      ${r.hits.join(', ')}`);
console.log('');
console.log(`【标识符类】${ids.length} 个，其中 ${idsOver} 个出现 >3 份业务文档（按规定只改 ref/ 即可，不算违规）`);
console.log('');
console.log('--- 穿透最广的标识符 top 12（提醒：改名时记得同步 ref/）---');
for(const r of ids.filter(r=>r.biz>3).slice(0,12))console.log(`  [${r.biz}] ${r.probe.slice(0,40)}`);
console.log('');
const ok=rulesPass===rules.length;
console.log('='.repeat(60));
console.log(ok?'判定：✅ 达标（规定类全部 ≤3）':'判定：❌ 未达标');
console.log('='.repeat(60));
process.exit(ok?0:1);
