"""Portable AC7 Steam green-button entry and first-time setup dialog."""
import ctypes as C
from ctypes import wintypes as W
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import traceback

from steam_entry import APP_ID, command_for, copy_launch_option, steam_arguments

TITLE = "皇牌空战 7 · 战役 24 槽"
THIS = Path(__file__).resolve().parent
FROZEN = bool(getattr(sys, "frozen", False))
APP = Path(sys.executable).resolve().parent if FROZEN else THIS
MOD_HOME = "AC7-Campaign16"
RELEASE = "0.4.0-campaign24"
ASSETS = {"catalog-native.json", "native_core.js", "native_menu_agent.js", "shadow_agent.js"}


def message(text):
    C.windll.user32.MessageBoxW(None, str(text), TITLE, 0x00002030 | 0x00010000)


def state_location():
    """Keep any game save written by the mod outside both stock and old-mod paths."""
    local = Path(os.environ["LOCALAPPDATA"]).resolve(strict=True)
    tag = hashlib.sha256(os.path.normcase(str(APP.parent)).encode("utf-8")).hexdigest()[:16]
    portable = local / MOD_HOME
    instance = portable / tag
    for directory in (portable, instance):
        if directory.is_symlink() or directory.is_junction():
            raise RuntimeError("便携版数据目录指向其他位置，已取消启动。")
        directory.mkdir(exist_ok=True)
        if not directory.is_dir() or directory.resolve(strict=True) != directory:
            raise RuntimeError("便携版数据目录不安全，已取消启动。")
    return instance, tag


def json_event(log, name, **values):
    log.write(json.dumps({"event": name, **values}, ensure_ascii=False) + "\n")
    log.flush()


def win_arguments(command_line):
    count = C.c_int()
    split = C.windll.shell32.CommandLineToArgvW
    split.argtypes = (W.LPCWSTR, C.POINTER(C.c_int))
    split.restype = C.POINTER(W.LPWSTR)
    free = C.windll.kernel32.LocalFree
    free.argtypes = (C.c_void_p,)
    free.restype = C.c_void_p
    output = split(command_line, C.byref(count))
    if not output:
        raise C.WinError()
    try:
        return [output[i] for i in range(count.value)]
    finally:
        free(output)


def check_owned_arguments(host, pid, shadow):
    if not pid or host.process_path(pid) != host.EXE:
        return False
    shell = Path(os.environ["SystemRoot"]) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    script = (
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
        f"(Get-CimInstance Win32_Process -Filter 'ProcessId = {int(pid)}').CommandLine"
    )
    raw = subprocess.check_output([str(shell), "-NoProfile", "-NonInteractive", "-Command", script],
                                  timeout=8, creationflags=subprocess.CREATE_NO_WINDOW)
    command_line = raw.decode("utf-8-sig", "strict").strip()
    if not command_line:
        return False
    arguments = [s.casefold() for s in win_arguments(command_line)[1:]]
    profile_args = [s for s in arguments if s == "-userdir" or s.startswith("-userdir=")]
    return (profile_args == [f"-UserDir={shadow}".casefold()] and
            arguments.count("-savetouserdir") == 1 and host.process_path(pid) == host.EXE)


def inspect_package(host):
    fingerprints = json.loads((THIS / "asset-integrity.json").read_text(encoding="utf-8"))
    if not isinstance(fingerprints, dict) or set(fingerprints) != ASSETS:
        raise RuntimeError("MOD 完整性清单不匹配。请重新解压同一个安装包。")
    for name, digest in fingerprints.items():
        if host.sha(THIS / name) != digest:
            raise RuntimeError("MOD 文件损坏。请重新解压同一个安装包，不要单独移动启动器。")
    if not host.EXE.is_file():
        raise RuntimeError("启动器放错位置。请把整个 AC7-Campaign16-Steam 文件夹放在 Ace7Game.exe 旁边。")
    if host.sha(host.EXE) != host.EXE_HASH:
        raise RuntimeError("当前游戏版本不兼容；未启动游戏，也未加载 MOD。")

    import frida
    from frida import _frida
    packed_dll = Path(_frida.__file__).resolve(strict=True)
    bundle = Path(getattr(sys, "_MEIPASS", THIS)).resolve(strict=True)
    if FROZEN and (not packed_dll.is_relative_to(bundle) or not bundle.is_relative_to(APP)):
        raise RuntimeError("未从便携包中加载运行组件；未启动游戏。")
    system_python = any(
        (Path(p) / "python.exe").is_file() for p in (os.environ.get("PATH") or "").split(os.pathsep) if p
    )
    return {
        "portable_version": RELEASE, "portable": FROZEN, "launcher": str(Path(sys.executable).resolve()),
        "python_version": sys.version.split()[0], "frida_version": frida.__version__,
        "frida_inside_bundle": packed_dll.is_relative_to(bundle) and FROZEN,
        "asset_count": len(fingerprints), "path_lists_python": system_python,
        "game_exe_matches": True, "steam_launch_app_id": 502500,
    }


def single_instance(tag):
    k = C.WinDLL("kernel32", use_last_error=True)
    k.CreateMutexW.argtypes = (C.c_void_p, W.BOOL, W.LPCWSTR)
    k.CreateMutexW.restype = W.HANDLE
    k.CloseHandle.argtypes = (W.HANDLE,)
    k.ReleaseMutex.argtypes = (W.HANDLE,)
    C.set_last_error(0)
    handle = k.CreateMutexW(None, True, "Local\\AC7-Campaign16-" + tag)
    error = C.get_last_error()
    if not handle:
        raise C.WinError(error)
    if error == 183:
        k.CloseHandle(handle)
        raise RuntimeError("战役零件槽启动器已经在运行，不会启动第二次。")
    return k, handle


def main():
    arguments = sys.argv[1:]
    mode = arguments[0] if arguments else "--setup"
    checking = arguments == ["--check"]
    log_path = None
    try:
        state, tag = state_location()
        log_path = state / f"portable-boot-{time.time_ns()}.jsonl"
        with log_path.open("x", encoding="utf-8", buffering=1) as log:
            prior = (sys.stdout, sys.stderr)
            sys.stdout = log
            sys.stderr = log
            try:
                import campaign_host as host
                json_event(log, "portable-verified", **inspect_package(host), check_only=checking)
                if checking:
                    return 0
                if not arguments:
                    option = command_for(Path(sys.executable).resolve())
                    copy_launch_option(option)
                    json_event(log, "steam-option-copied")
                    message("启动选项已复制。\n\nSteam 库 → 右键《皇牌空战 7》→ 属性 → 通用 → 启动选项，粘贴一次。\n之后只点 Steam 的绿色「开始游戏」。\n\n要玩原版：退出游戏后，移除这条启动选项。")
                    return 0
                json_event(log, "steam-entry-attempt", argc=len(arguments),
                           steam_app_id=any(os.environ.get(k)==APP_ID for k in ("SteamAppId","SteamGameId")))
                mode = steam_arguments(arguments, host.EXE, os.environ)
                json_event(log, "steam-entry-verified", mode=mode, game="Ace7Game.exe")
                if mode == "--steam-probe":
                    return 0
                k, handle = single_instance(tag)
                try:
                    # Don't let Windows binaries inherit this app's bundled DLL lookup.
                    C.windll.kernel32.SetDllDirectoryW(None)
                    host.STATE_HOME = state
                    host.safe_command_line = lambda pid, shadow: check_owned_arguments(host, pid, shadow)
                    host.NOTIFY_CLOSE = lambda: message(
                        "这次未能加载 MOD。请关闭本次打开的游戏窗口，再查看日志。"
                    )
                    host.run(direct=True, resume=None)  # never re-enter Steam -applaunch
                    json_event(log, "portable-exited", status="normal")
                    return 0
                finally:
                    k.ReleaseMutex(handle)
                    k.CloseHandle(handle)
            except Exception as err:
                json_event(log, "portable-error", detail=str(err))
                traceback.print_exc(file=log)
                raise
            finally:
                sys.stdout, sys.stderr = prior
    except Exception as err:
        if not checking and mode != "--steam-probe":
            hint = f"\n\n日志：{log_path}" if log_path else ""
            message(str(err) + hint)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
