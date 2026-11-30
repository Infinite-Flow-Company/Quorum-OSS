#!/usr/bin/env python3
"""Quorum 共享凭据：SOPS + age 多接收者加密存进 Git；明文只在内存里，或显式导出到 600 文件。

每个成员有自己的 age 身份（私钥只在本机），公钥登记在 secrets/registry.json；
另有一把恢复钥由项目负责人存飞书加密文档。任一授权私钥都能解密全部共享凭据。
说明见 docs/06-密钥管理.md。
"""
import argparse
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import sys
import tempfile

ROOT = Path(os.environ.get('QUORUM_ROOT') or Path(__file__).resolve().parents[1])
CONFIG = ROOT / '.local/secrets-config.json'
REGISTRY = ROOT / 'secrets/registry.json'
SOPS_YAML = ROOT / '.sops.yaml'
AGE_DIR = Path(os.environ.get('QUORUM_AGE_DIR') or Path.home() / '.config/sops/age')
NAME_RE = re.compile(r'^[a-z][a-z0-9-]{1,31}$')
AGE_PUB_RE = re.compile(r'^age1[0-9a-z]{58}$')


class SecretError(Exception):
    pass


# ───── 基础 ─────

def run(args, data=None, env=None, cwd=None):
    """失败时不显示子进程输出（可能含明文）。"""
    try:
        result = subprocess.run(args, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                cwd=cwd or ROOT, env=env, timeout=120)
    except (OSError, subprocess.TimeoutExpired):
        raise SecretError('工具无法运行或超时；检查 sops / age 是否安装（brew install sops age）。') from None
    if result.returncode:
        raise SecretError('工具执行失败；输出已隐藏，请检查身份、权限或网络。')
    return result.stdout


def private_file(path):
    path = Path(path).expanduser().absolute()
    if path.is_symlink() or not path.is_file():
        raise SecretError('私密文件缺失或是符号链接：' + str(path))
    if stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise SecretError('私密文件必须仅限本人访问（chmod 600）：' + str(path))
    return path


def private_dir(path):
    path = Path(path).expanduser().absolute()
    if path.is_symlink():
        raise SecretError('私密目录不能是符号链接。')
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.chmod(0o700)
    return path


def write_private(path, data):
    """不覆盖已有的不同文件。"""
    path = Path(path).expanduser().absolute()
    if path.is_symlink():
        raise SecretError('拒绝写入符号链接。')
    if path.exists():
        if private_file(path).read_bytes() == data:
            return path
        raise SecretError('目标已存在且内容不同；请换一个输出路径：' + str(path))
    private_dir(path.parent)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    return path


def write_json(path, obj):
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + '\n')
    os.replace(tmp, path)


def local_config():
    try:
        return json.loads(private_file(CONFIG).read_text())
    except SecretError:
        if not CONFIG.exists():
            raise SecretError('本机还没有配置身份：新成员运行 join，首次建库运行 init。') from None
        raise


def registry():
    data = json.loads(REGISTRY.read_text())
    if data.get('project') != 'quorum':
        raise SecretError('项目清单不匹配。')
    return data


def credential(name):
    item = registry()['credentials'].get(name)
    if not item:
        raise SecretError('凭据未登记：先在 secrets/registry.json 里写明用途、环境和运行位置。')
    return item


def encrypted_path(name):
    path = ROOT / credential(name)['encrypted_file']
    if path.parent != ROOT / 'secrets' or not path.name.endswith('.enc.json'):
        raise SecretError('加密路径不符合约定（secrets/<名称>.enc.json）。')
    return path


def my_identity(identity=None):
    return private_file(identity or local_config()['memberIdentity'])


def public_key(identity):
    return run(['age-keygen', '-y', str(private_file(identity))]).decode().strip()


def recipients(reg=None):
    reg = reg or registry()
    return {name: r['public_key'] for name, r in reg['recipients'].items()}


def write_sops_yaml(reg):
    keys = sorted(set(recipients(reg).values()))
    if not keys:
        raise SecretError('没有任何接收者。')
    SOPS_YAML.write_text(
        '# 由 scripts/secrets.py 按 secrets/registry.json 生成，不要手改\n'
        'creation_rules:\n  - path_regex: secrets/[^/]+\\.enc\\.json$\n'
        '    age: ' + ','.join(keys) + '\n')


def sops(args, identity, data=None):
    identity = private_file(identity)
    # 隔离：只用指定的这一把私钥，不读本机其他默认身份
    with tempfile.TemporaryDirectory(prefix='quorum-sops-') as home:
        env = {k: v for k, v in os.environ.items() if not k.startswith('SOPS_AGE_')}
        env.update(HOME=home, XDG_CONFIG_HOME=home, SOPS_AGE_KEY_FILE=str(identity))
        return run(['sops', '--config', str(SOPS_YAML), *args], data, env)


def decode(path, identity):
    raw = sops(['decrypt', '--input-type', 'json', '--output-type', 'json', str(path)], identity)
    value = json.loads(raw)
    if set(value) != {'value'} or not isinstance(value['value'], str):
        raise SecretError('密文结构不符合约定。')
    return value['value']


def file_recipients(path):
    """不解密，只读密文里登记的接收者公钥。"""
    obj = json.loads(Path(path).read_text())
    return {r['recipient'] for r in obj['sops'].get('age', [])}


# ───── 格式校验 ─────

SPACE_KEYS = {'chat_id', 'repo_url', 'app_id', 'app_secret', 'verification_token'}


def validate(name, value):
    item = credential(name)
    if not value or len(value.encode()) > 256 * 1024:
        raise SecretError('凭据为空或超过 256 KiB。')
    if item['kind'] == 'spaces':
        try:
            spaces = json.loads(value)
        except ValueError:
            raise SecretError('SPACES 必须是 JSON。') from None
        if not isinstance(spaces, dict) or not spaces:
            raise SecretError('SPACES 必须是“空间 ID → 配置”的非空对象。')
        for sid, cfg in spaces.items():
            if not re.match(r'^[A-Za-z0-9_-]{1,64}$', sid) or not isinstance(cfg, dict):
                raise SecretError('空间 ID 只能是字母数字、下划线、连字符。')
            missing = SPACE_KEYS - {k for k, v in cfg.items() if isinstance(v, str) and v}
            if missing:
                raise SecretError('空间 ' + sid + ' 缺少字段：' + '、'.join(sorted(missing)))


# ───── 命令 ─────

def cmd_init(name):
    if not NAME_RE.match(name):
        raise SecretError('名字用小写字母、数字、连字符，例如 xiaoshuo。')
    reg = registry()
    if reg['recipients'] or SOPS_YAML.exists() or list((ROOT / 'secrets').glob('*.enc.json')):
        raise SecretError('凭据库已初始化；新成员请用 join。')
    member = AGE_DIR / ('quorum-' + name + '.txt')
    recovery = AGE_DIR / 'quorum-recovery.txt'
    for path in (member, recovery):
        if path.exists() or path.is_symlink():
            raise SecretError('身份文件已存在，不生成替代钥：' + str(path))
    private_dir(AGE_DIR)
    for path in (member, recovery):
        write_private(path, run(['age-keygen']))
    reg['recipients'] = {
        name: {'public_key': public_key(member), 'role': 'member'},
        'recovery': {'public_key': public_key(recovery), 'role': 'recovery'},
    }
    write_json(REGISTRY, reg)
    write_sops_yaml(reg)
    write_private(CONFIG, (json.dumps({'memberName': name, 'memberIdentity': str(member),
                                       'recoveryIdentity': str(recovery)}, indent=2) + '\n').encode())
    print('已建立你的身份和恢复钥（私钥在 ' + str(AGE_DIR) + '，不在仓库里）。')
    print('下一步：把恢复钥文件 ' + str(recovery) + ' 的内容存进飞书加密文档（不要发群、不要截图），')
    print('确认能在另一台设备取回后，可删除本机这份。然后提交 secrets/registry.json 和 .sops.yaml。')


def cmd_join(name):
    if not NAME_RE.match(name):
        raise SecretError('名字用小写字母、数字、连字符，例如 wang。')
    reg = registry()
    if not reg['recipients']:
        raise SecretError('凭据库还没初始化；由第一个人运行 init。')
    member = AGE_DIR / ('quorum-' + name + '.txt')
    if member.exists():
        private_file(member)
    else:
        private_dir(AGE_DIR)
        write_private(member, run(['age-keygen']))
    pub = public_key(member)
    existing = reg['recipients'].get(name)
    if existing and existing['public_key'] != pub:
        raise SecretError('清单里已有同名成员且公钥不同；换一个名字，或请已有成员先 remove-member。')
    reg['recipients'][name] = {'public_key': pub, 'role': 'member'}
    write_json(REGISTRY, reg)
    write_sops_yaml(reg)
    if not CONFIG.exists():
        write_private(CONFIG, (json.dumps({'memberName': name, 'memberIdentity': str(member)}, indent=2) + '\n').encode())
    print('你的公钥已登记：' + pub)
    print('下一步：提交并推送 secrets/registry.json 和 .sops.yaml，请任一已有成员拉取后运行')
    print('  python3 scripts/secrets.py rekey')
    print('他推送后你就能解密。私钥在 ' + str(member) + '，不要发给任何人。')


def cmd_rekey(identity=None):
    """按清单重写 .sops.yaml，并把所有密文的接收者更新为清单里的成员（需要能解密的人来跑）。"""
    reg = registry()
    write_sops_yaml(reg)
    key = my_identity(identity)
    want = set(recipients(reg).values())
    files = sorted((ROOT / 'secrets').glob('*.enc.json'))
    for path in files:
        if file_recipients(path) == want:
            continue
        before = decode(path, key)
        sops(['updatekeys', '--yes', '--input-type', 'json', str(path)], key)
        if file_recipients(path) != want or decode(path, key) != before:
            raise SecretError('更新接收者后核验失败：' + path.name)
        print(path.name + '：接收者已更新。')
    print('完成。提交并推送 secrets/ 和 .sops.yaml。')


def cmd_remove_member(name, identity=None):
    reg = registry()
    if name not in reg['recipients'] or reg['recipients'][name]['role'] == 'recovery':
        raise SecretError('清单里没有这个成员（恢复钥不能用这条命令移除）。')
    del reg['recipients'][name]
    write_json(REGISTRY, reg)
    cmd_rekey(identity)
    print('注意：' + name + ' 曾经能解密，旧值仍可能在他手里。请到各服务后台轮换已启用的凭据，再用 set 写入新值。')


def cmd_list():
    reg = registry()
    print('接收者：')
    for name, r in reg['recipients'].items():
        print('  ' + name + '（' + r['role'] + '）' + r['public_key'][:12] + '…')
    print('凭据：')
    for name, item in reg['credentials'].items():
        print('  ' + name + '：' + item['description'] + ' [' + item['status'] + ']')


def cmd_check(identity=None):
    reg = registry()
    want = set(recipients(reg).values())
    expected_yaml = ','.join(sorted(want))
    if expected_yaml not in (SOPS_YAML.read_text() if SOPS_YAML.exists() else ''):
        raise SecretError('.sops.yaml 与清单的接收者不一致；运行 rekey。')
    keys = [identity] if identity else [v for k, v in local_config().items() if k.endswith('Identity')]
    problems = 0
    for name, item in reg['credentials'].items():
        path = encrypted_path(name)
        if item['status'] != 'active':
            print(name + '：尚未启用。')
            continue
        if not path.exists():
            print(name + '：已启用但缺少密文。')
            problems += 1
            continue
        have = file_recipients(path)
        if have != want:
            print(name + '：密文接收者与清单不一致（' + str(len(have)) + ' / ' + str(len(want)) + '），运行 rekey。')
            problems += 1
        values = [decode(path, k) for k in keys]
        for v in values:
            validate(name, v)
        if len(set(values)) != 1:
            raise SecretError('不同身份解出的值不一致：' + name)
        print(name + '：解密、格式' + ('、接收者' if have == want else '') + '通过。')
    if problems:
        raise SecretError(str(problems) + ' 项未通过。')


def save(name, value, identity=None):
    validate(name, value)
    key = my_identity(identity)
    path = encrypted_path(name)
    encrypted = sops(['encrypt', '--input-type', 'json', '--output-type', 'json',
                      '--filename-override', str(path), '/dev/stdin'],
                     key, json.dumps({'value': value}).encode())
    fd, temporary = tempfile.mkstemp(prefix=path.name + '.', suffix='.tmp', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(encrypted)
            stream.flush()
            os.fsync(stream.fileno())
        if decode(temporary, key) != value:
            raise SecretError('新密文解密核验失败。')
        if file_recipients(temporary) != set(recipients().values()):
            raise SecretError('新密文接收者与清单不一致；先运行 rekey。')
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)
    reg = registry()
    if reg['credentials'][name]['status'] != 'active':
        reg['credentials'][name]['status'] = 'active'
        write_json(REGISTRY, reg)


def safe_export_path(output):
    path = Path(output).expanduser().absolute()
    resolved = path.resolve()
    if resolved.is_relative_to(ROOT.resolve()) and not resolved.is_relative_to((ROOT / '.local').resolve()):
        raise SecretError('明文只能导出到项目外或被忽略的 .local/ 目录。')
    return path


def cmd_export(name, output, identity=None):
    if credential(name)['status'] != 'active':
        raise SecretError('凭据尚未启用。')
    value = decode(encrypted_path(name), my_identity(identity))
    path = write_private(safe_export_path(output), value.encode())
    print('已导出到权限 600 的文件：' + str(path) + '（用完请删除）')


def cmd_install_worker(identity=None):
    """把 SPACES 从内存经 stdin 交给 wrangler，不落盘、不进命令参数。"""
    name = 'worker-spaces-production'
    if credential(name)['status'] != 'active':
        raise SecretError('worker-spaces-production 尚未启用；先用 set 写入。')
    value = decode(encrypted_path(name), my_identity(identity))
    validate(name, value)
    wrangler = shlex.split(os.environ.get('QUORUM_WRANGLER', 'npx wrangler'))
    run([*wrangler, 'secret', 'put', 'SPACES', '--config', 'server/wrangler.toml'], value.encode(),
        env=os.environ.copy())
    print('已写入 Worker secret SPACES（共 ' + str(len(json.loads(value))) + ' 个空间）。Cloudflare 不能读回，请在群里 @Quorum 验证。')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='action', required=True)
    for cmd in ('init', 'join'):
        p = sub.add_parser(cmd)
        p.add_argument('--name', required=True, help='你的名字（小写英文），如 xiaoshuo')
    sub.add_parser('list')
    for cmd in ('check', 'rekey', 'install-worker'):
        sub.add_parser(cmd).add_argument('--identity', help='指定私钥文件（如恢复钥）；默认用本机配置')
    rm = sub.add_parser('remove-member')
    rm.add_argument('--name', required=True)
    rm.add_argument('--identity')
    st = sub.add_parser('set')
    st.add_argument('name')
    st.add_argument('--file', help='从文件读；默认从标准输入读。不要把值写在命令参数里')
    st.add_argument('--identity')
    ex = sub.add_parser('export')
    ex.add_argument('name')
    ex.add_argument('--output', required=True)
    ex.add_argument('--identity')
    a = parser.parse_args()

    if a.action == 'init':
        cmd_init(a.name)
    elif a.action == 'join':
        cmd_join(a.name)
    elif a.action == 'list':
        cmd_list()
    elif a.action == 'check':
        cmd_check(a.identity)
    elif a.action == 'rekey':
        cmd_rekey(a.identity)
    elif a.action == 'remove-member':
        cmd_remove_member(a.name, a.identity)
    elif a.action == 'set':
        credential(a.name)
        value = Path(a.file).expanduser().read_text() if a.file else sys.stdin.read()
        save(a.name, value.strip() if credential(a.name)['kind'] == 'spaces' else value, a.identity)
        print(a.name + '：新密文已保存并核验。请提交并推送 secrets/；运行副本（如 Worker secret）需另行更新。')
    elif a.action == 'export':
        cmd_export(a.name, a.output, a.identity)
    elif a.action == 'install-worker':
        cmd_install_worker(a.identity)


if __name__ == '__main__':
    try:
        main()
    except SecretError as error:
        print(str(error) + ' 未打印凭据。', file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError, KeyError):
        print('操作未完成；请检查工具、私密文件权限、清单和路径。未打印凭据。', file=sys.stderr)
        sys.exit(1)
