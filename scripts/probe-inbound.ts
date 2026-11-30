/** G1：通过真实 AgentExecutor 验证附件内容读取，不连接飞书，不改变成员配置。
 * 先运行 scripts/create-inbound-fixtures.py 生成合成夹具，再执行：
 * node scripts/probe-inbound.ts --fixtures .local/g1-fixtures --json .local/g1-results.json
 * 预期答案从不进入模型可读的仓库或授权目录；当前读取路径与生产快照一致。
 */
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { AgentExecutor } from '../daemon/src/adapters.ts';
import { loadConfig, type Config } from '../daemon/src/config.ts';
import { resolveTool } from '../daemon/src/process.ts';

const { values } = parseArgs({options:{fixtures:{type:'string'},json:{type:'string'},transport:{type:'boolean'},format:{type:'string'}}});
if (!values.fixtures || !values.json) throw new Error('需要 --fixtures 合成夹具目录和 --json 结果路径');
if(values.format && !['image','pdf'].includes(values.format))throw new Error('--format 只能是 image 或 pdf');
const fixtures=resolve(values.fixtures), reportPath=resolve(values.json);
const expected=JSON.parse(await readFile(join(fixtures,'expected.json'),'utf8'));
const personal=loadConfig();
const root=await mkdtemp(join(tmpdir(),'quorum-inbound-probe-'));
const oldHome=process.env.QUORUM_HOME;
process.env.QUORUM_HOME=join(root,'home');
const results: Record<string,unknown>[]=[];
const {createServer}=await import('node:http');
let transportBytes=Buffer.alloc(0),transportName='';
const transport=createServer(async(req,res)=>{
  if(req.headers.authorization!=='Bearer synthetic'){res.writeHead(401);res.end();return;}
  const form=new FormData();form.set('items',JSON.stringify([{messageId:'synthetic-source',name:transportName,status:'attached',index:0}]));
  form.append('files',new File([transportBytes],transportName));
  const r=new Response(form);res.setHeader('content-type',r.headers.get('content-type')!);res.end(Buffer.from(await r.arrayBuffer()));
});
if(values.transport)await new Promise<void>(r=>transport.listen(0,'127.0.0.1',r));
const transportServer=values.transport?'http://127.0.0.1:'+(transport.address() as {port:number}).port:'';
try {
  const repo=join(root,'source'),remote=join(root,'remote.git');
  await mkdir(repo);
  const git=(...args:string[])=>execFileSync('git',args,{cwd:repo,stdio:'pipe'}).toString().trim();
  git('init','-b','main');git('config','user.name','Synthetic Probe');git('config','user.email','probe@example.invalid');
  await writeFile(join(repo,'README.md'),'合成附件内容测试仓库，不含预期答案。\n');
  git('add','.');git('commit','-m','synthetic fixture');git('clone','--bare',repo,remote);git('remote','add','origin',remote);
  for (const tool of ['codex','claude'] as const) for (const format of (values.format?[values.format]:['image','pdf']) as ('image'|'pdf')[]) {
    const fixture=expected[format], filename=fixture.file;
    if(!/^sample\.(png|jpg|pdf)$/.test(filename))throw new Error('只接受合成夹具文件名');
    const bytes=await readFile(join(fixtures,filename));
    if (createHash('sha256').update(bytes).digest('hex')!==fixture.sha256) throw new Error('夹具与预期清单不一致');
    const grant=join(root,tool+'-'+format);await mkdir(grant);if(!values.transport)await copyFile(join(fixtures,filename),join(grant,filename));
    transportBytes=bytes;transportName=filename;
    const cfg:Config={server:transportServer,token:values.transport?'synthetic':'',default_tool:tool,tools:personal?.tools,models:personal?.models,
      spaces:{[tool+'-'+format]:{work_repo:repo,granted_dirs:[grant],auto_answer:true}}};
    const bin=resolveTool(tool,cfg.tools?.[tool]);
    let version='unavailable';if(bin)try{version=execFileSync(bin,['--version'],{stdio:'pipe'}).toString().trim();}catch{}
    const selection=cfg.models?.[tool];
    const item:Record<string,unknown>={tool,format,version,selection:selection??'工具默认（未固定）',fixture_sha256:fixture.sha256,
      method:values.transport?'HTTP multipart -> receiveInbound -> attachments/ -> AgentExecutor.run 原样只读调用':'AgentExecutor.run 原样只读调用；无额外工具、网络或格式转换；附件经授权快照路径加入'};
    const ac=new AbortController(),timer=setTimeout(()=>ac.abort(),180000),started=Date.now();
    try {
      const detail=format==='image'?'图片中的 Reference 是什么？图中有几个蓝色正方形？只输出 JSON，字段 reference、count。':'PDF 正文中的 Reference 是什么？试点预算是多少单位？只输出 JSON，字段 reference、budget。';
      const answer=await new AgentExecutor(()=>cfg).run({type:'task',task_id:'synthetic-'+tool+'-'+format,mode:'read',inbound:values.transport,
        question:`读取授权资料快照中的 ${filename}。${detail} 必须真正读取文件内容；读不到就明确说读不到，不按文件名猜测。`,
        thread:[],asker_name:'合成测试者',member_name:'测试成员',deadline:Date.now()+180000},
        {spaceId:tool+'-'+format,signal:ac.signal});
      await writeFile(join(fixtures,tool+'-'+format+'-answer.txt'),answer.text,{mode:0o600});
      let actual:any;try{actual=JSON.parse(answer.text.match(/\{[\s\S]*\}/)?.[0]??'null');}catch{}
      item.reference_matches=actual?.reference===fixture.code;
      item.content_matches=format==='image'?actual?.count===fixture.blue_squares:actual?.budget===fixture.budget;
      item.passed=item.reference_matches===true&&item.content_matches===true;
    }catch(e){item.passed=false;item.error=(e as {code?:string}).code??'probe_failed';}
    finally {clearTimeout(timer);item.duration_ms=Date.now()-started;}
    results.push(item);console.log(JSON.stringify(item));
    await writeFile(reportPath,JSON.stringify({date:new Date().toISOString(),platform:process.platform,
      baseline_commit:execFileSync('git',['rev-parse','HEAD'],{stdio:'pipe'}).toString().trim(),results},null,2)+'\n',{mode:0o600});
  }
}finally {
  if(oldHome===undefined)delete process.env.QUORUM_HOME;else process.env.QUORUM_HOME=oldHome;
  transport.close();
  await rm(root,{recursive:true,force:true});
}
// 能力探测包含不支持的组合；是否可用看每项 passed，不把部分不支持等同于脚本错误。
