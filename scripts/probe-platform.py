#!/usr/bin/env python3
"""一条命令运行本机单元测试、只读边界、修订边界和合成闭环；不连接飞书。"""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--tool', required=True, choices=('codex', 'claude'))
    parser.add_argument('--json', default='.local/platform-probe.json')
    args = parser.parse_args()
    output = Path(args.json).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    report = {
        'date': datetime.now(timezone.utc).isoformat(),
        'platform': sys.platform, 'release': platform.release(),
        'tool': args.tool, 'passed': False, 'stages': [],
        'scope': '合成资料本机实测；不代表飞书跨成员验收或长期网络稳定性通过',
    }
    env = os.environ.copy()

    def stage(name, command, timeout=1200, evidence=None):
        print('正在检查：' + name, flush=True)
        item = {'name': name, 'passed': False}
        try:
            result = subprocess.run(command, cwd=ROOT, env=env, capture_output=True, text=True, timeout=timeout)
            item['exit_code'] = result.returncode
            item['passed'] = result.returncode == 0
            if evidence is not None:
                data = json.loads(evidence.read_text())
                entries = data.get('checks', data.get('results', []))
                item['checks'] = entries
                item['passed'] = item['passed'] and bool(entries) and all(x.get('passed') is True for x in entries)
        except (OSError, subprocess.SubprocessError, ValueError):
            item['error'] = '命令未完成或未生成有效结果；请检查依赖、工具登录与版本后重跑'
        report['stages'].append(item)
        print(('通过：' if item['passed'] else '未通过：') + name, flush=True)
        return item['passed']

    try:
        if sys.platform not in ('darwin', 'linux'):
            raise RuntimeError('请在 macOS 或 WSL2 / Linux 运行')
        for name in ('node', 'npm', 'git'):
            if not shutil.which(name):
                raise RuntimeError('缺少依赖：' + name)
        if args.tool == 'codex' and not Path('/usr/bin/curl').exists():
            raise RuntimeError('Codex 断网实测需要 /usr/bin/curl；Ubuntu 请先安装 curl')
        # 只输出所选工具路径，不导出 token 或配置正文。
        query = ('import {loadConfig} from "./daemon/src/config.ts";'
                 'import {resolveTool} from "./daemon/src/process.ts";'
                 f'const tool={json.dumps(args.tool)};'
                 'const bin=resolveTool(tool,loadConfig()?.tools?.[tool]);'
                 'if(!bin)process.exit(1);console.log(bin);')
        result = subprocess.run(['node', '--input-type=module', '-e', query], cwd=ROOT, capture_output=True, text=True)
        if result.returncode:
            raise RuntimeError('找不到所选工具，请在 WSL2 内安装并登录，或配置 [tools] 的完整路径')
        binary = result.stdout.strip()
        env['PATH'] = str(Path(binary).parent) + os.pathsep + env.get('PATH', '')
        report['versions'] = {name: subprocess.check_output([name, '--version'], cwd=ROOT, env=env, text=True, timeout=15).strip()
                              for name in ('node', 'git', args.tool)}
        report['commit'] = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
        with tempfile.TemporaryDirectory(prefix='quorum-platform-') as directory:
            temp = Path(directory)
            if not stage('单元测试', ['npm', 'test'], timeout=180):
                return 1
            if not stage('类型检查', ['npm', 'run', 'typecheck'], timeout=180):
                return 1
            if not stage('只读边界与规则继承', [sys.executable, f'scripts/runtime-probe-{args.tool}.py', '--json', str(temp / 'read.json')], evidence=temp / 'read.json'):
                return 1
            if not stage('修订写入边界', ['node', 'scripts/runtime-probe-revise.ts', '--tool', args.tool, '--json', str(temp / 'revise.json')], evidence=temp / 'revise.json'):
                return 1
            if not stage('修订提交与再次只读闭环', ['node', 'scripts/m3-smoke.ts', '--tool', args.tool, '--json', str(temp / 'roundtrip.json')], evidence=temp / 'roundtrip.json'):
                return 1
        report['passed'] = True
        return 0
    except (OSError, subprocess.SubprocessError, RuntimeError) as error:
        # 不记录工具原始输出或可能包含个人配置的异常正文。
        report['error'] = str(error) if isinstance(error, RuntimeError) else '依赖检查失败，请检查 Node 22.18+、Git 和工具登录'
        print(report['error'], flush=True)
        return 1
    finally:
        output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
        print('结果文件：' + str(output), flush=True)
        print('本机实测通过；仍须 Codex 审查后才能开启他人 @。' if report['passed'] else '未通过；保持 auto_answer = false，不接受他人 @。', flush=True)


if __name__ == '__main__':
    raise SystemExit(main())
