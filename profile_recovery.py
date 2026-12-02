"""Seed only missing AC7 primary saves in the isolated portable profile.

Call after the official saves have been opened with read-only sharing. Do not
treat another account's save, or an auxiliary file, as the missing primary.
"""
import hashlib
import os
from pathlib import Path
import re
import uuid

PRIMARY = 'ACE7Save.sav'
STEAM_ACCOUNT = re.compile(r'7656[0-9]{13}\Z')


def plain_path(path):
    if (not path.is_absolute() or path.is_symlink() or path.is_junction()
            or path.resolve() != path):
        raise RuntimeError('存档路径含重定向，已取消复制')
    return path


def regular_save(path):
    plain_path(path)
    if not path.is_file():
        return False
    st = path.stat()
    if not st.st_size or st.st_nlink != 1:
        raise RuntimeError('发现空存档或共享链接，不会覆盖')
    return True


def seed_one(source, target):
    if regular_save(target):
        return False
    if target.exists():
        raise RuntimeError('独立存档名称已被其他类型文件占用')
    plain_path(target.parent).mkdir(exist_ok=True)
    plain_path(target.parent)
    if os.name != 'nt':
        raise RuntimeError('独立存档恢复仅适用于 Windows')
    payload = source.read_bytes()
    digest = hashlib.sha256(payload).digest()
    temporary = plain_path(target.with_name(f'.ac7-recover-{uuid.uuid4().hex}.tmp'))
    own_temporary = False
    try:
        with temporary.open('xb') as f:
            own_temporary = True
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        if (not payload or hashlib.sha256(source.read_bytes()).digest() != digest
                or hashlib.sha256(temporary.read_bytes()).digest() != digest):
            raise RuntimeError('独立存档副本未通过校验，不会提交')
        try:
            # Windows rename is atomic and fails rather than replacing a file
            # which appeared in the isolated profile while we were copying.
            os.rename(temporary, target)
        except FileExistsError:
            if not regular_save(target):
                raise
            return False
        own_temporary = False
        if hashlib.sha256(target.read_bytes()).digest() != digest:
            raise RuntimeError('独立存档副本提交后未通过校验')
        return True
    finally:
        if own_temporary:
            temporary.unlink(missing_ok=True)


def restore_missing_primary_saves(stock_root, profile_root, only_account=None):
    stock = plain_path(Path(stock_root))
    profile = plain_path(Path(profile_root))
    if (stock.is_relative_to(profile) or profile.is_relative_to(stock)
            or not stock.is_dir() or not profile.parent.is_dir()):
        raise RuntimeError('正式存档与独立存档的目录不正确')
    if only_account is not None:
        if not STEAM_ACCOUNT.fullmatch(only_account):
            raise ValueError('无效的 Steam 存档目录标识')
        candidates = [Path(only_account, PRIMARY)]
    else:
        candidates = [Path(PRIMARY)]
        for entry in stock.iterdir():
            if STEAM_ACCOUNT.fullmatch(entry.name) and plain_path(entry).is_dir():
                candidates.append(Path(entry.name, PRIMARY))
    sources = [relative for relative in candidates if regular_save(stock / relative)]
    if not sources:
        raise RuntimeError('没有找到可安全复制的正式战役存档')
    profile.mkdir(exist_ok=True)
    plain_path(profile)
    return sum(seed_one(stock / relative, plain_path(profile / relative)) for relative in sources)
