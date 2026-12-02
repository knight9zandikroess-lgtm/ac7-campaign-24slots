"""Steam launch-option validation; never runs a substituted command."""
import ctypes as C
from ctypes import wintypes as W
from pathlib import Path
import time

APP_ID = "502500"


def command_for(launcher):
    target = str(launcher)
    if any(c in target for c in '"\r\n%'):
        raise ValueError("启动器路径包含 Steam 启动选项不支持的字符。")
    return f'"{target}" --steam %command%'


def steam_arguments(args, game, env):
    if len(args) != 2 or args[0] not in ("--steam", "--steam-probe"):
        raise ValueError("Steam 没有传来预期的游戏启动命令。请重新复制本包的启动选项，不要追加参数。")
    if not any(env.get(key) == APP_ID for key in ("SteamAppId", "SteamGameId")):
        raise ValueError("未检测到《皇牌空战 7》的 Steam 启动环境。请从 Steam 库点「开始游戏」。")
    try:
        supplied = Path(args[1])
        if not supplied.is_absolute():
            supplied = game.parent / supplied
        if supplied.resolve(strict=True) != game.resolve(strict=True):
            raise ValueError()
    except (OSError, RuntimeError, ValueError):
        raise ValueError("Steam 传入的程序不是当前游戏目录中的 Ace7Game.exe。未启动游戏。") from None
    return args[0]


def copy_launch_option(value):
    user=C.WinDLL("user32", use_last_error=True)
    kernel=C.WinDLL("kernel32", use_last_error=True)
    user.CreateWindowExW.argtypes=(W.DWORD,W.LPCWSTR,W.LPCWSTR,W.DWORD,C.c_int,C.c_int,C.c_int,C.c_int,W.HWND,W.HMENU,W.HINSTANCE,C.c_void_p)
    user.CreateWindowExW.restype=W.HWND
    user.DestroyWindow.argtypes=(W.HWND,)
    user.OpenClipboard.argtypes=(W.HWND,)
    user.EmptyClipboard.argtypes=()
    user.CloseClipboard.argtypes=()
    user.SetClipboardData.argtypes=(W.UINT,W.HANDLE)
    user.SetClipboardData.restype=W.HANDLE
    kernel.GetModuleHandleW.argtypes=(W.LPCWSTR,)
    kernel.GetModuleHandleW.restype=W.HMODULE
    kernel.GlobalAlloc.argtypes=(W.UINT,C.c_size_t)
    kernel.GlobalAlloc.restype=W.HGLOBAL
    kernel.GlobalFree.argtypes=(W.HGLOBAL,)
    kernel.GlobalFree.restype=W.HGLOBAL
    kernel.GlobalLock.argtypes=(W.HGLOBAL,)
    kernel.GlobalLock.restype=C.c_void_p
    kernel.GlobalUnlock.argtypes=(W.HGLOBAL,)
    raw=(value+"\0").encode("utf-16-le")
    hwnd=user.CreateWindowExW(0,"STATIC","",0x80000000,0,0,0,0,None,None,kernel.GetModuleHandleW(None),None)
    if not hwnd:
        raise C.WinError(C.get_last_error())
    handle=None
    opened=False
    try:
        handle=kernel.GlobalAlloc(2,len(raw))
        if not handle:
            raise C.WinError(C.get_last_error())
        ptr=kernel.GlobalLock(handle)
        if not ptr:
            raise C.WinError(C.get_last_error())
        try:
            C.memmove(ptr,raw,len(raw))
        finally:
            kernel.GlobalUnlock(handle)
        for _ in range(12):
            if user.OpenClipboard(hwnd):
                opened=True
                break
            time.sleep(0.04)
        if not opened or not user.EmptyClipboard() or not user.SetClipboardData(13,handle):
            raise C.WinError(C.get_last_error())
        handle=None
    finally:
        if opened:
            user.CloseClipboard()
        if handle:
            kernel.GlobalFree(handle)
        user.DestroyWindow(hwnd)
