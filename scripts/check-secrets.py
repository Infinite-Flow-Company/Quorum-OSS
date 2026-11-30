#!/usr/bin/env python3
"""检查 Git 暂存区（或某个提交）里有没有明文密钥。只报告路径和原因，不打印匹配值。"""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
# Git 提交和附件转发共用同一套已知凭据模式；路径策略仍分别处理。
PATTERNS = [re.compile(r['pattern'].encode(), (re.I if 'i' in r['flags'] else 0) |
                       (re.M if 'm' in r['flags'] else 0))
            for r in json.loads((ROOT / 'shared/credential-patterns.json').read_text())]
ALLOWED_IN_SECRETS = ('secrets/registry.json', 'secrets/README.md')


def git(*args):
    result = subprocess.run(['git', *args], cwd=ROOT, capture_output=True)
    if result.returncode:
        raise RuntimeError('无法读取 Git 对象。')
    return result.stdout


def inspect(path, data):
    parts = Path(path).parts
    name = Path(path).name
    if ('.local' in parts or 'node_modules' in parts or '.wrangler' in parts
            or name in ('.dev.vars', 'config.toml', '.env') or name.startswith('.env.')
            or path.endswith(('.pem', '.key', '.agekey'))):
        return '禁止提交的私密或本机文件'
    if path.startswith('secrets/') and path.endswith('.enc.json'):
        try:
            obj = json.loads(data)
            if (set(obj) != {'value', 'sops'} or not obj['value'].startswith('ENC[AES256_GCM,')
                    or not obj['sops']['mac'].startswith('ENC[AES256_GCM,') or len(obj['sops']['age']) < 2):
                return '密文结构不对，或接收者少于 2 个（至少一名成员 + 恢复钥）'
        except (ValueError, KeyError, TypeError, AttributeError):
            return '密文结构错误'
        return None
    if path.startswith('secrets/') and path not in ALLOWED_IN_SECRETS:
        return '未登记的密钥目录文件'
    if any(p.search(data) for p in PATTERNS):
        return '疑似明文密钥'
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--ref', help='检查指定提交；默认检查暂存区')
    args = parser.parse_args()
    if args.ref:
        ref = git('rev-parse', '--verify', args.ref + '^{commit}').decode().strip()
        names = git('ls-tree', '-rz', '--name-only', ref)
    else:
        ref = ''
        names = git('ls-files', '--cached', '-z')
    failures, count = [], 0
    for raw in names.split(b'\0'):
        if not raw:
            continue
        name = raw.decode()
        reason = inspect(name, git('show', (ref + ':' if ref else ':') + name))
        if reason:
            failures.append((name, reason))
        count += 1
    for name, reason in failures:
        print(name + '：' + reason, file=sys.stderr)
    if failures:
        raise RuntimeError('密钥检查未通过；未打印任何匹配值。')
    print('Git 密钥检查通过：' + str(count) + ' 个文件。')


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, OSError, UnicodeError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
