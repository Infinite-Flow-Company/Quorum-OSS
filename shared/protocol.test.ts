import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDaemonMessage, parseServerMessage } from "./protocol.ts";

test("parseDaemonMessage 校验字段", () => {
  assert.deepEqual(parseDaemonMessage('{"type":"accepted","task_id":"t"}'), { type: "accepted", task_id: "t" });
  assert.equal(parseDaemonMessage('{"type":"hello","tool":"gpt","auto_answer":true,"daemon_version":"1"}'), null);
  assert.equal(parseDaemonMessage('{"type":"error","task_id":"t","code":"nope"}'), null);
  assert.equal(parseDaemonMessage('{"type":"result","task_id":"t","tool":"codex","text":"x"}'), null);
  assert.equal(parseDaemonMessage("not json"), null);
  const r = parseDaemonMessage('{"type":"result","task_id":"t","tool":"codex","text":"x","repo_ref":{"branch":"main","commit":"c"},"extra":1}');
  assert.deepEqual(r, { type: "result", task_id: "t", tool: "codex", text: "x", repo_ref: { branch: "main", commit: "c" } });
  const selected = { ...r, model: "owner-model", effort: "medium" };
  assert.deepEqual(parseDaemonMessage(JSON.stringify(selected)), selected);
  assert.deepEqual(parseDaemonMessage(JSON.stringify({...selected,networked:true})),{...selected,networked:true});
  assert.equal(parseDaemonMessage(JSON.stringify({...selected,networked:'true'})),null);
  assert.equal(parseDaemonMessage(JSON.stringify({ ...selected, model: "invalid\nmodel" })), null);
});

test("parseServerMessage", () => {
  const ok = { type: "task", task_id: "t", mode: "read", question: "q", thread: [], asker_name: "a", member_name: "m", deadline: 1 };
  assert.ok(parseServerMessage(JSON.stringify(ok)));
  assert.equal(parseServerMessage(JSON.stringify({ ...ok, mode: "write" })), null);
  assert.ok(parseServerMessage(JSON.stringify({...ok,approved:true,triage:false})));
  assert.equal(parseServerMessage(JSON.stringify({...ok,approved:true,mode:'revise'})),null);
  assert.equal(parseServerMessage(JSON.stringify({...ok,approved:true,triage:true})),null);
  assert.equal(parseServerMessage(JSON.stringify({...ok,approved:'yes'})),null);
});

test('自动结果协议不接受附件字段',()=>{
 const result={type:'result',task_id:'t',tool:'codex',text:'a',repo_ref:{branch:'main',commit:'c'}};
 for(const field of ['attachments','imageKeys','fileKeys','fileNames'])assert.equal(parseDaemonMessage(JSON.stringify({...result,[field]:[]})),null);
});
