/** 收件只承载同话题资源；key 只在服务端使用，不交给模型。 */
export interface ResourceRef { messageId: string; key: string; type: 'image'|'file'; name: string }
export interface InboundItem { messageId: string; name: string; status: 'attached'|'unsupported'|'limit'|'download_failed'; index?: number }
export interface InboundBatch { items: InboundItem[]; files: { name: string; bytes: Uint8Array<ArrayBuffer> }[] }
export const inboundTypeSupported=(name:string,type:string)=>type==='image'||/\.(pdf|txt|md|csv|json|ya?ml|toml|log)$/i.test(name);

/** 用真实文件头命名；飞书返回的图片编码可能与上传文件扩展名不同。 */
export function inboundImageExtension(bytes:Uint8Array):'png'|'jpg'|undefined {
  if([137,80,78,71,13,10,26,10].every((b,i)=>bytes[i]===b))return 'png';
  if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'jpg';
  return undefined;
}
