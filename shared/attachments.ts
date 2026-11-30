/** 本人确认回帖的附件边界；不持久化文件内容，不记录命中的凭据。 */
import rules from './credential-patterns.json' with { type: 'json' };
import { MAX_ATTACHMENTS } from './messages.ts';
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_FILE_BYTES = 30 * 1024 * 1024;
export const MAX_MULTIPART_BYTES = MAX_ATTACHMENT_BYTES + 1024 * 1024;
export interface AttachmentManifest { name: string; size: number; sha256: string; kind: 'image' | 'file'; mime: string }
export interface AttachmentData extends AttachmentManifest { bytes: Uint8Array<ArrayBuffer> }
export class AttachmentError extends Error {}
const patterns = rules.map(r => new RegExp(r.pattern, r.flags));
export async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2,'0')).join('');
}
export function privateAttachmentName(name: string): boolean {
  return /(^|[\\/])(?:\.env(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|auth\.json|quorum-recovery\.txt)$/i.test(name)
    || /\.(?:pem|key|agekey)$/i.test(name);
}
export function checkAttachmentCount(count: number): void {
  if (count > MAX_ATTACHMENTS) throw new AttachmentError('too_many_attachments');
}
export function checkAttachmentSizes(items: {size: number; kind: string}[]): void {
  checkAttachmentCount(items.length);
  for (const a of items) if (a.size <= 0 || a.size > (a.kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES)) throw new AttachmentError('attachment_size_limit');
  if (items.reduce((n,a)=>n+a.size,0)>MAX_ATTACHMENT_BYTES) throw new AttachmentError('attachments_total_limit_20mb');
}
export async function inspectAttachment(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<AttachmentData> {
  if (!name || name.length > 255 || /[\\/\x00-\x1f\x7f]/.test(name)) throw new AttachmentError('invalid_attachment_name');
  if (privateAttachmentName(name)) throw new AttachmentError('private_attachment_rejected');
  const ext=name.split('.').at(-1)?.toLowerCase();
  const imageTypes:Record<string,string>={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',bmp:'image/bmp'};
  const mime=imageTypes[ext??'']??(ext==='pdf'?'application/pdf':'application/octet-stream'), kind=mime.startsWith('image/')?'image':'file';
  checkAttachmentSizes([{size:bytes.length,kind}]);
  if (kind==='image') {
    const head=String.fromCharCode(...bytes.slice(0,16));
    const valid=ext==='png' ? head.startsWith('\x89PNG\r\n\x1a\n') : ['jpg','jpeg'].includes(ext??'') ? bytes[0]===255&&bytes[1]===216&&bytes[2]===255
      : ext==='gif' ? /^GIF8[79]a/.test(head) : ext==='webp' ? head.startsWith('RIFF')&&head.slice(8,12)==='WEBP' : head.startsWith('BM');
    if (!valid) throw new AttachmentError('invalid_image_format');
  }
  // 常见文本按内容检测，不只信扩展名。图片/PDF 等二进制不是全格式内容审查。
  const encoding=bytes[0]===255&&bytes[1]===254?'utf-16le':bytes[0]===254&&bytes[1]===255?'utf-16be':'utf-8';
  if (kind!=='image' && ext!=='pdf' && (encoding!=='utf-8'||!bytes.slice(0,4096).includes(0))) {
    const text=new TextDecoder(encoding).decode(bytes);
    if (patterns.some(p=>p.test(text))) throw new AttachmentError('credential_in_attachment');
  }
  return {name,size:bytes.length,kind,mime,sha256:await digest(bytes),bytes};
}
export function manifest(a: AttachmentManifest): AttachmentManifest {
  return {name:a.name,size:a.size,sha256:a.sha256,kind:a.kind,mime:a.mime};
}
