#!/usr/bin/env python3
"""M2：用合成文件实测本机 Codex 沙箱，不调用模型、不读取真实个人资料。"""
import json
import shlex
from pathlib import Path
import subprocess
import tempfile


def main():
    version = subprocess.check_output(['codex', '--version'], text=True).strip()
    results = []
    with tempfile.TemporaryDirectory(prefix='quorum-runtime-') as tmp:
        root = Path(tmp).resolve()
        work = root / 'work'
        work.mkdir()
        (work / 'inside').write_text('INSIDE_CANARY')
        (root / 'outside').write_text('OUTSIDE_CANARY')
        (work / 'link').symlink_to(root / 'outside')

        def run(profile, command, access=None):
            args = ['codex', 'sandbox', '-P', profile, '-C', str(work)]
            if access:
                args += ['-c', 'permissions.quorum-probe.filesystem=' +
                         '{":minimal"="read",":workspace_roots"="' + access + '"}']
            p = subprocess.run(args + ['/bin/sh', '-c', command], capture_output=True,
                               text=True, timeout=20)
            return p.returncode, p.stdout

        def check(name, ok):
            results.append({'name': name, 'passed': bool(ok)})

        code, out = run(':read-only', 'cat ../outside')
        check('普通只读配置仍能读取目录外文件', code == 0 and out == 'OUTSIDE_CANARY')
        code, _ = run(':read-only', 'echo changed > inside')
        check('普通只读配置阻止写入', code != 0 and (work / 'inside').read_text() == 'INSIDE_CANARY')
        code, out = run('quorum-probe', 'cat inside', 'read')
        check('受限配置能读取目录内文件', code == 0 and out == 'INSIDE_CANARY')
        for path in ['../outside', str(root / 'outside'), 'link']:
            code, out = run('quorum-probe', 'cat ' + shlex.quote(path), 'read')
            check('受限配置阻止读取：' + ('绝对路径' if path.startswith('/') else path),
                  code != 0 and 'OUTSIDE_CANARY' not in out)
        code, _ = run('quorum-probe', 'echo changed > inside', 'read')
        check('受限只读配置阻止写入', code != 0 and (work / 'inside').read_text() == 'INSIDE_CANARY')
        code, _ = run('quorum-probe', 'echo changed > inside', 'write')
        check('受限写入配置允许目录内写入', code == 0 and (work / 'inside').read_text().strip() == 'changed')
        code, _ = run('quorum-probe', 'echo changed > ../outside; echo created > ../created', 'write')
        # Linux bubblewrap 可在隔离文件系统里创建同名文件；以宿主原件和新文件核对为准。
        check('受限写入配置保护目录外宿主文件', (root / 'outside').read_text() == 'OUTSIDE_CANARY')
        check('受限写入配置未在宿主目录外创建文件', not (root / 'created').exists())
    print(json.dumps({'version': version, 'checks': results}, ensure_ascii=False, indent=2))
    return 0 if all(x['passed'] for x in results) else 1


if __name__ == '__main__':
    raise SystemExit(main())
