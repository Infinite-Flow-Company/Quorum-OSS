import {test} from 'node:test';
import assert from 'node:assert/strict';
import {inspectAttachment,checkAttachmentCount,checkAttachmentSizes,MAX_ATTACHMENT_BYTES,MAX_FILE_BYTES,MAX_IMAGE_BYTES} from './attachments.ts';
const bytes=(s:string)=>new TextEncoder().encode(s);
test('附件按实际内容生成摘要，支持图片、PDF、文本且摘要随内容变化',async()=>{
 const png=await inspectAttachment('图.png',Uint8Array.from([137,80,78,71,13,10,26,10,0]));
 const pdf=await inspectAttachment('方案.pdf',bytes('%PDF-1.7\n合成测试'));
 assert.equal(png.kind,'image'); assert.equal(pdf.kind,'file');
 assert.notEqual((await inspectAttachment('a.txt',bytes('旧正文'))).sha256,(await inspectAttachment('a.txt',bytes('新正文'))).sha256);
 await assert.rejects(inspectAttachment('fake.png',bytes('not an image')),/invalid_image/);
});
test('附件数量、空文件、单个与合计大小上限',()=>{
 assert.throws(()=>checkAttachmentCount(6),/too_many/);
 assert.throws(()=>checkAttachmentSizes([{size:0,kind:'file'}]),/size_limit/);
 assert.throws(()=>checkAttachmentSizes([{size:MAX_IMAGE_BYTES+1,kind:'image'}]),/size_limit/);
 assert.throws(()=>checkAttachmentSizes([{size:MAX_FILE_BYTES+1,kind:'file'}]),/size_limit/);
 assert.throws(()=>checkAttachmentSizes([{size:MAX_ATTACHMENT_BYTES,kind:'file'},{size:1,kind:'file'}]),/total_limit/);
});
test('拒绝明显敏感文件和已有规则识别的凭据，错误不带密钥',async()=>{
 for(const name of ['.env','.env.production','id_ed25519','private.pem','auth.json'])await assert.rejects(inspectAttachment(name,bytes('x')),/private_attachment/);
 const utf16=Uint8Array.from(Buffer.concat([Buffer.from([255,254]),Buffer.from('sk-proj-'+'u'.repeat(40),'utf16le')]));
 await assert.rejects(inspectAttachment('windows.txt',utf16),/credential_in_attachment/);
 for(const value of ['-----BEGIN OPENSSH PRIVATE KEY-----','AGE-SECRET-KEY-'+'A'.repeat(40),'ghp_'+'a'.repeat(40),'sk-proj-'+'x'.repeat(40),'token = "'+'A'.repeat(40)+'"']) {
  await assert.rejects(inspectAttachment('notes.txt',bytes(value)),(e:Error)=>e.message==='credential_in_attachment');
 }
});
