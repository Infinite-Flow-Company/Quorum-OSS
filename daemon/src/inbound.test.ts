import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {receiveInbound} from './inbound.ts';
const cfg={server:'https://example.invalid',token:'synthetic',default_tool:'codex' as const,spaces:{}};
test('收到附件只按安全生成路径写入；逐条标注来源与未带上原因',async()=>{
 const root=await mkdtemp(join(tmpdir(),'inbound-test-')),dir=join(root,'attachments');
 try {
 const fetchFn=(async()=>{const form=new FormData();form.set('items',JSON.stringify([{messageId:'m1',name:'a.pdf',status:'attached',index:0},{messageId:'m2',name:'b.mp4',status:'unsupported'},{messageId:'m3',name:'c.pdf',status:'limit'}]));form.append('files',new File(['content'],'../../a.pdf'));return new Response(form);}) as typeof fetch;
 const note=await receiveInbound(cfg,'s','t',dir,AbortSignal.timeout(1000),fetchFn);
 const names=await readdir(dir);assert.equal(names.length,1);assert.ok(!names[0].includes('/'));assert.equal(await readFile(join(dir,names[0]),'utf8'),'content');
 assert.match(note,/来源消息 m1/);assert.match(note,/已附上/);assert.match(note,/格式未支持/);assert.match(note,/数量或合计大小限制/);
 }finally{await rm(root,{recursive:true,force:true});}
});
test('附件传输失败明确说明，空列表不建立目录；不让 token 进入返回提示',async()=>{
 const root=await mkdtemp(join(tmpdir(),'inbound-test-'));try{
 const dir=join(root,'empty');const note=await receiveInbound(cfg,'s','t',dir,AbortSignal.timeout(1000),(async()=>new Response('',{status:403})) as typeof fetch);
 assert.match(note,/附件未带上/);assert.ok(!note.includes(cfg.token));
 const empty=await receiveInbound(cfg,'s','t',dir,AbortSignal.timeout(1000),(async()=>{const f=new FormData();f.set('items','[]');return new Response(f);}) as typeof fetch);
 assert.equal(empty,'');await assert.rejects(readdir(dir));
 }finally{await rm(root,{recursive:true,force:true});}
});
