import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { reviseRepository } from "./revise.ts";

async function fixture(run: (f: { repo: string; remote: string; git: (...a: string[]) => string; before: string }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "quorum-revise-test-")), repo = join(root,"repo"), remote = join(root,"remote.git");
  await mkdir(repo);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "pipe" }).toString().trim();
  try {
    git("init","-b","main"); git("config","user.name","Test"); git("config","user.email","test@example.invalid");
    await writeFile(join(repo,"plan.md"),"old"); await writeFile(join(repo,".gitignore"),".local/\n");
    git("add","."); git("commit","-m","initial"); git("clone","--bare",repo,remote); git("remote","add","origin",remote);
    await run({ repo, remote, git, before: git("rev-parse","HEAD") });
  } finally { await rm(root,{recursive:true,force:true}); }
}

test("修订：守护进程提交一个新版本，推送并核对远端", () => fixture(async ({repo,git,before}) => {
  await mkdir(join(repo,".local")); await writeFile(join(repo,".local","private"),"private");
  const result = await reviseRepository(repo,"task-1",new AbortController().signal,async (_repo,ref,denied) => {
    assert.equal(ref.commit,before); assert.equal(ref.branch,"main"); assert.ok(denied.includes(".local"));
    await writeFile(join(repo,"plan.md"),"new");return "changed plan";
  });
  assert.equal(result.text,"changed plan"); assert.notEqual(result.repo_ref.commit,before);
  assert.equal(git("rev-parse","HEAD^"),before);
  assert.equal(git("ls-remote","--heads","origin","refs/heads/main").split(/\s+/)[0],result.repo_ref.commit);
  assert.equal(git("status","--porcelain"),"");
}));

test("工作区有未提交/未跟踪内容，或分支不同步时，不运行模型", () => fixture(async ({repo,git}) => {
  let calls=0;const edit=async()=>{calls++;return "";};const signal=new AbortController().signal;
  await writeFile(join(repo,"untracked"),"user work");
  await assert.rejects(reviseRepository(repo,"t",signal,edit),{code:"dirty_worktree"});
  git("add",".");git("commit","-m","local user commit");
  await assert.rejects(reviseRepository(repo,"t",signal,edit),{code:"repo_failed"});
  assert.equal(calls,0);
}));

test("推送失败保留本地提交，不重跑模型，不自动强推", () => fixture(async ({repo,remote,git,before}) => {
  await writeFile(join(remote,"hooks","pre-receive"),"#!/bin/sh\nexit 1\n",{mode:0o755});
  let calls=0;
  await assert.rejects(reviseRepository(repo,"t",new AbortController().signal,async()=>{
    calls++;await writeFile(join(repo,"plan.md"),"new");return "changed";
  }),{code:"push_failed"});
  assert.equal(calls,1);assert.notEqual(git("rev-parse","HEAD"),before);
  assert.equal(git("ls-remote","--heads","origin","refs/heads/main").split(/\s+/)[0],before);
  assert.equal(await readFile(join(repo,"plan.md"),"utf8"),"new");
}));

test("模型失败时保留改动，未创建提交或推送；无改动不报修订成功", () => fixture(async ({repo,git,before}) => {
  await assert.rejects(reviseRepository(repo,"t",new AbortController().signal,async()=>"no change"),{code:"tool_failed"});
  await assert.rejects(reviseRepository(repo,"t",new AbortController().signal,async()=>{
    await writeFile(join(repo,"plan.md"),"partial");throw new Error("failed");
  }));
  assert.equal(await readFile(join(repo,"plan.md"),"utf8"),"partial");assert.equal(git("rev-parse","HEAD"),before);
}));

test("修订没有在文件改动中写入来源链接时，不创建提交", () => fixture(async ({repo,git,before}) => {
  await assert.rejects(reviseRepository(repo,"t",new AbortController().signal,async()=>{
    await writeFile(join(repo,"plan.md"),"changed without source");return "changed";
  },"https://example.invalid/source"),{code:"tool_failed"});
  assert.equal(git("rev-parse","HEAD"),before);
  assert.equal(await readFile(join(repo,"plan.md"),"utf8"),"changed without source");
}));
