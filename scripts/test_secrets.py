"""scripts/secrets.py 的多人流程测试：用真实 sops / age，在临时目录里模拟两台电脑。
运行：python3 -m unittest discover -s scripts -p 'test_secrets.py' -v
"""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
SECRET = 'app-secret-VALUE-1234567890abcdef'
SPACES = {'q1': {'chat_id': 'oc_1', 'repo_url': 'https://github.com/a/b', 'app_id': 'cli_x',
                 'app_secret': SECRET, 'verification_token': 'vt-0123456789abcdef'}}


def have_tools():
    return all(shutil.which(t) for t in ('sops', 'age', 'age-keygen'))


@unittest.skipUnless(have_tools(), '需要 sops 和 age')
class MultiMember(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='quorum-secrets-test-'))
        self.outputs = []
        for who in ('a', 'b'):
            root = self.tmp / ('repo-' + who)
            (root / 'secrets').mkdir(parents=True)
            (root / 'server').mkdir()
            # 流程从未初始化的副本开始，不继承真实仓库已登记的成员与凭据状态。
            reg = json.loads((REPO / 'secrets/registry.json').read_text())
            reg['recipients'] = {}
            for item in reg['credentials'].values():
                item['status'] = 'pending'
            (root / 'secrets/registry.json').write_text(json.dumps(reg))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)
        for out in self.outputs:
            self.assertNotIn(SECRET, out, '输出里出现了明文')

    def sh(self, who, *args, stdin=None, ok=True, env=None):
        e = {**os.environ, 'QUORUM_ROOT': str(self.tmp / ('repo-' + who)),
             'QUORUM_AGE_DIR': str(self.tmp / ('age-' + who)), **(env or {})}
        r = subprocess.run([sys.executable, str(HERE / 'secrets.py'), *args], input=stdin,
                           capture_output=True, text=True, env=e)
        self.outputs.append(r.stdout + r.stderr)
        if ok:
            self.assertEqual(r.returncode, 0, r.stderr)
        else:
            self.assertNotEqual(r.returncode, 0, r.stdout)
        return r.stdout + r.stderr

    def sync(self, src, dst):
        """模拟 git push / pull：只同步进 Git 的文件"""
        s, d = self.tmp / ('repo-' + src), self.tmp / ('repo-' + dst)
        shutil.copy(s / '.sops.yaml', d / '.sops.yaml')
        for f in (s / 'secrets').iterdir():
            if f.name == 'registry.json' or f.name.endswith('.enc.json'):
                shutil.copy(f, d / 'secrets' / f.name)

    def test_full_flow(self):
        # 1. 第一个人建库，写入 SPACES
        self.sh('a', 'init', '--name', 'alice')
        self.sh('a', 'init', '--name', 'alice', ok=False)  # 不重复建
        self.assertEqual(stat_mode(self.tmp / 'age-a/quorum-alice.txt'), 0o600)
        self.sh('a', 'set', 'worker-spaces-production', stdin='{"q1": {"chat_id": "x"}}', ok=False)  # 缺字段
        self.sh('a', 'set', 'worker-spaces-production', stdin=json.dumps(SPACES))
        enc = (self.tmp / 'repo-a/secrets/worker-spaces-production.enc.json').read_text()
        self.assertNotIn(SECRET, enc)
        self.assertIn('通过', self.sh('a', 'check'))

        # 2. 第二个人克隆、加入；在别人 rekey 之前解不开
        self.sync('a', 'b')
        self.sh('b', 'join', '--name', 'bob')
        self.sh('b', 'check', ok=False)

        # 3. bob 推送清单 → alice 拉取后 rekey → 推送 → bob 能解密
        self.sync('b', 'a')
        self.sh('a', 'check', ok=False)  # 清单变了、密文还没更新
        self.sh('a', 'rekey')
        self.sh('a', 'check')
        self.sync('a', 'b')
        self.sh('b', 'check')
        out = self.tmp / 'export/spaces.json'
        self.sh('b', 'export', 'worker-spaces-production', '--output', str(out))
        self.assertEqual(json.loads(out.read_text()), SPACES)
        self.assertEqual(stat_mode(out), 0o600)
        self.sh('b', 'export', 'worker-spaces-production', '--output', str(self.tmp / 'repo-b/leak.json'), ok=False)

        # 4. 恢复钥单独就能解密
        self.sh('a', 'check', '--identity', str(self.tmp / 'age-a/quorum-recovery.txt'))

        # 5. install-worker 只经 stdin 交给 wrangler
        sink = self.tmp / 'wrangler-stdin.txt'
        fake = self.tmp / 'fake_wrangler.py'
        fake.write_text('import sys,pathlib\nassert sys.argv[1:4]==["secret","put","SPACES"]\n'
                        f'pathlib.Path({str(sink)!r}).write_text(sys.stdin.read())\n')
        self.sh('b', 'install-worker', env={'QUORUM_WRANGLER': f'{sys.executable} {fake}'})
        self.assertEqual(json.loads(sink.read_text()), SPACES)

        # 6. 移除 bob 后，新密文他解不开
        self.sh('a', 'remove-member', '--name', 'bob')
        self.sync('a', 'b')
        self.sh('b', 'check', ok=False)
        self.sh('a', 'check')


def stat_mode(p):
    return os.stat(p).st_mode & 0o777


class Checker(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('check_secrets', HERE / 'check-secrets.py')
        self.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.mod)

    def test_flags(self):
        i = self.mod.inspect
        self.assertIsNotNone(i('docs/x.md', json.dumps({'app_secret': SECRET}).encode()))
        self.assertIsNotNone(i('notes.toml', b'token = "' + b'a' * 43 + b'"'))
        self.assertIsNotNone(i('AGE.txt', b'AGE-SECRET-KEY-1' + b'Q' * 58))
        self.assertIsNotNone(i('server/.dev.vars', b'x'))
        self.assertIsNotNone(i('.local/secrets-config.json', b'{}'))
        self.assertIsNotNone(i('secrets/plain.json', b'{}'))
        self.assertIsNotNone(i('secrets/x.enc.json', b'{"value": "plain"}'))
        self.assertIsNone(i('server/src/core.test.ts', b'verification_token: "vt"'))
        self.assertIsNone(i('secrets/registry.json', (REPO / 'secrets/registry.json').read_bytes()))


if __name__ == '__main__':
    unittest.main()
