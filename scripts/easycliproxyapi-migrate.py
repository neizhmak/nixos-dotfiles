#!/usr/bin/env python3
"""Migrate EasyCLIProxyAPI state from Windows directory to NixOS-WSL data directory."""

import argparse
import os
import re
import shutil
import sqlite3
import sys
from pathlib import Path


def adapt_config_toml(raw: str, target_port: int | None = None) -> str:
    out_lines: list[str] = []
    for line in raw.splitlines():
        if re.match(r'^\s*auth-dir\s*=', line):
            out_lines.append('auth-dir = "../oauth"')
        elif re.match(r'^\s*run-on-startup\s*=', line):
            out_lines.append('run-on-startup = false')
        elif target_port is not None and re.match(r'^\s*port\s*=', line):
            out_lines.append(f'port = {target_port}')
        else:
            out_lines.append(line)
    return '\n'.join(out_lines) + ('\n' if raw.endswith('\n') or out_lines else '')


def adapt_config_yaml(raw: str, linux_data_dir: Path, target_port: int | None = None) -> str:
    gemini_dir = str(linux_data_dir / 'cpa-core' / 'data' / 'gemini-app2api')
    out_lines: list[str] = []
    in_server = False
    for line in raw.splitlines():
        if line and not line[0].isspace() and not line.startswith('#'):
            in_server = line.startswith('server:')
        if target_port is not None and in_server and re.match(r'^\s{2}port:\s*\d+', line):
            out_lines.append(f'  port: {target_port}')
        elif re.match(r'^\s*auth-dir\s*:', line):
            indent = line[:len(line) - len(line.lstrip())]
            out_lines.append(f'{indent}auth-dir: ../oauth')
        elif re.match(r'^\s*data_dir\s*:', line):
            indent = line[:len(line) - len(line.lstrip())]
            out_lines.append(f'{indent}data_dir: "{gemini_dir}"')
        else:
            out_lines.append(line)
    return '\n'.join(out_lines) + ('\n' if raw.endswith('\n') or out_lines else '')


def backup_sqlite_db(src_db: Path, dst_db: Path) -> None:
    if not src_db.is_file():
        return
    dst_db.parent.mkdir(parents=True, exist_ok=True)
    tmp_db = dst_db.with_name(f'.{dst_db.name}.tmp.{os.getpid()}')
    stage_dir = dst_db.parent / f'.stage-{src_db.name}-{os.getpid()}'
    try:
        if tmp_db.exists():
            tmp_db.unlink()
        if stage_dir.exists():
            shutil.rmtree(stage_dir, ignore_errors=True)
        stage_dir.mkdir(parents=True, exist_ok=True)

        # Stage db + wal + shm onto native Linux fs first so DrvFs byte-range locks never block SQLite WAL recovery
        for suffix in ('', '-wal', '-shm'):
            cand = src_db.with_name(src_db.name + suffix)
            if cand.is_file():
                shutil.copy2(cand, stage_dir / cand.name)

        src_conn = sqlite3.connect(str(stage_dir / src_db.name), timeout=15.0)
        dst_conn = sqlite3.connect(str(tmp_db))
        try:
            src_conn.backup(dst_conn)
        finally:
            dst_conn.close()
            src_conn.close()

        os.chmod(tmp_db, 0o600)
        os.replace(tmp_db, dst_db)
        for suffix in ('-wal', '-shm'):
            stale = dst_db.with_name(dst_db.name + suffix)
            if stale.exists():
                stale.unlink()
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)
        if tmp_db.exists():
            try:
                tmp_db.unlink()
            except OSError:
                pass


def sync_oauth_dir(src_oauth: Path, dst_oauth: Path) -> int:
    if not src_oauth.is_dir():
        return 0
    dst_oauth.mkdir(parents=True, exist_ok=True)
    os.chmod(dst_oauth, 0o700)
    copied = 0
    for entry in sorted(src_oauth.iterdir()):
        if entry.name == 'logs' or entry.name.endswith('.lock'):
            continue
        dst_entry = dst_oauth / entry.name
        if entry.is_dir():
            if dst_entry.exists():
                shutil.rmtree(dst_entry)
            shutil.copytree(entry, dst_entry)
            copied += 1
        elif entry.is_file():
            tmp = dst_oauth / f'.{entry.name}.tmp.{os.getpid()}'
            shutil.copy2(entry, tmp)
            os.chmod(tmp, 0o600)
            os.replace(tmp, dst_entry)
            copied += 1
    return copied


def disable_windows_autostart(win_dir: Path) -> bool:
    cfg_path = win_dir / 'config.toml'
    if not cfg_path.is_file():
        return False
    raw = cfg_path.read_text(encoding='utf-8')
    updated = re.sub(r'(?m)^(\s*run-on-startup\s*=\s*)true\b', r'\1false', raw)
    if updated != raw:
        cfg_path.write_text(updated, encoding='utf-8')
        return True
    return False


def migrate(win_dir: Path, dst_dir: Path, target_port: int | None = None, oauth_only: bool = False) -> None:
    if not win_dir.is_dir():
        raise RuntimeError(f'Windows EasyCLIProxyAPI directory not found: {win_dir}')

    dst_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(dst_dir, 0o700)
    (dst_dir / 'cpa-core').mkdir(parents=True, exist_ok=True)
    (dst_dir / 'usage-records').mkdir(parents=True, exist_ok=True)
    (dst_dir / 'agent-usage').mkdir(parents=True, exist_ok=True)

    oauth_count = sync_oauth_dir(win_dir / 'oauth', dst_dir / 'oauth')
    backup_sqlite_db(win_dir / 'usage-records' / 'usage.db', dst_dir / 'usage-records' / 'usage.db')
    backup_sqlite_db(win_dir / 'agent-usage' / 'agent_usage.db', dst_dir / 'agent-usage' / 'agent_usage.db')

    if not oauth_only:
        win_toml = win_dir / 'config.toml'
        if win_toml.is_file():
            adapted_toml = adapt_config_toml(win_toml.read_text(encoding='utf-8'), target_port=target_port)
            tmp_toml = dst_dir / f'.config.toml.tmp.{os.getpid()}'
            tmp_toml.write_text(adapted_toml, encoding='utf-8')
            os.chmod(tmp_toml, 0o600)
            os.replace(tmp_toml, dst_dir / 'config.toml')

        win_yaml = win_dir / 'cpa-core' / 'config.yaml'
        if win_yaml.is_file():
            adapted_yaml = adapt_config_yaml(
                win_yaml.read_text(encoding='utf-8'),
                linux_data_dir=dst_dir,
                target_port=target_port,
            )
            tmp_yaml = dst_dir / 'cpa-core' / f'.config.yaml.tmp.{os.getpid()}'
            tmp_yaml.write_text(adapted_yaml, encoding='utf-8')
            os.chmod(tmp_yaml, 0o600)
            os.replace(tmp_yaml, dst_dir / 'cpa-core' / 'config.yaml')

        for simple_file in ('theme-selection.json', 'usage-view-preferences.json'):
            src_f = win_dir / simple_file
            if src_f.is_file():
                dst_f = dst_dir / simple_file
                shutil.copy2(src_f, dst_f)
                os.chmod(dst_f, 0o600)

    print(f'Migrated {oauth_count} OAuth/state items and databases into {dst_dir}', flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description='Migrate EasyCLIProxyAPI data from Windows to Linux')
    parser.add_argument('--win-dir', default='/mnt/c/Users/User/Downloads/EasyCLIProxyAPI-v0.2.96-Windows-amd64')
    parser.add_argument('--dst-dir', default='/var/lib/easycliproxyapi')
    parser.add_argument('--port', type=int, default=None, help='Override core port in migrated config')
    parser.add_argument('--oauth-only', action='store_true', help='Only sync oauth/ and SQLite usage databases')
    parser.add_argument('--disable-win-autostart', action='store_true', help='Set run-on-startup = false in Windows config.toml')
    args = parser.parse_args()

    try:
        win_dir = Path(args.win_dir)
        dst_dir = Path(args.dst_dir)
        migrate(win_dir, dst_dir, target_port=args.port, oauth_only=args.oauth_only)
        if args.disable_win_autostart:
            if disable_windows_autostart(win_dir):
                print(f'Disabled run-on-startup in {win_dir / "config.toml"}', flush=True)
    except Exception as exc:
        print(f'Migration error: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
