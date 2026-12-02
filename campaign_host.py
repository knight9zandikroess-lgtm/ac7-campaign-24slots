"""Launch only a separately profiled session of the known Steam build.

This host is prepared in the workspace first. It is not an installer. It never
takes over an existing process or writes to the Steam install or original data.
"""
from pathlib import Path
import argparse
import ctypes as C
from ctypes import wintypes as W
import hashlib
import json
import os
import queue
import shutil
import subprocess
import sys
import time
import uuid
import winreg

import frida
from profile_recovery import restore_missing_primary_saves

ASSET_ROOT=Path(__file__).resolve().parent
ROOT=Path(sys.executable).resolve().parent if getattr(sys, 'frozen', False) else ASSET_ROOT
STATE_HOME=None
NOTIFY_CLOSE=None
EXE=ROOT.parent/'Ace7Game.exe'
EXE_HASH='c7da97f5f8a807d4f1264adbb074146fcffe9bdc2ffa98791b822cd28e558f4f'
BASE=Path(os.environ['LOCALAPPDATA']) / 'BANDAI NAMCO Entertainment' / 'ACE COMBAT 7'
LEGACY_F22_PROFILE='f22a-campaign-16.json'
K=C.WinDLL('kernel32',use_last_error=True)
K.CreateFileW.argtypes=(W.LPCWSTR,W.DWORD,W.DWORD,C.c_void_p,W.DWORD,W.DWORD,C.c_void_p)
K.CreateFileW.restype=W.HANDLE
K.CloseHandle.argtypes=(W.HANDLE,)
K.OpenProcess.argtypes=(W.DWORD,W.BOOL,W.DWORD);K.OpenProcess.restype=W.HANDLE
K.QueryFullProcessImageNameW.argtypes=(W.HANDLE,W.DWORD,W.LPWSTR,C.POINTER(W.DWORD))
K.QueryFullProcessImageNameW.restype=W.BOOL
INVALID=C.c_void_p(-1).value


def sha(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()


def checked_path(path):
    if path.resolve()!=path or path.is_symlink():
        raise RuntimeError('测试配置路径含重定向')
    return path


def campaign_profiles(state, aircraft):
    """Prepare names, not saves. Never clone an F-22A loadout to another plane."""
    profiles,disabled={},[]
    for key in aircraft:
        if not isinstance(key,str) or not key.isascii() or not key.isdecimal() or str(int(key))!=key or not 0<int(key)<4096:
            raise ValueError('机型目录含有无效标识')
        plane=int(key)
        # Never overwrite the 16-slot sidecar. Until a first confirmed edit,
        # it remains the read-only seed. After that only the v2 file is authoritative.
        f=checked_path(state/f'campaign24-plane-{plane}.json')
        legacy=checked_path(state/(LEGACY_F22_PROFILE if plane==110 else f'campaign16-plane-{plane}.json'))
        temp=checked_path(state/f'loadout24-{plane}-{uuid.uuid4().hex}.tmp')
        selected,version,size=(f,2,24) if f.exists() else (legacy,1,16)
        raw=None
        if selected.exists():
            try:
                if selected.stat().st_size>4096:raise ValueError()
                raw=selected.read_bytes().decode('utf-8-sig');o=json.loads(raw)
                if (not isinstance(o,dict) or set(o)!={'version','mode','plane','slots'} or
                    type(o['version']) is not int or o['version']!=version or type(o['plane']) is not int or
                    o['plane']!=plane or o['mode']!='campaign' or type(o['slots']) is not list or
                    len(o['slots'])!=size or any(type(v) is not int or not 0<=v<=4096 for v in o['slots'])):
                    raise ValueError()
            except (ValueError,UnicodeError):
                disabled.append(plane);continue  # keep this file intact, other aircraft remain usable
        profiles[key]={'file':str(f),'pending':str(temp),'existing':raw}
    return profiles,disabled


def existing_files(root):
    return {p:sha(p) for p in root.rglob('*') if p.is_file() and p.suffix.lower() in ('.sav','.ini','.vdf')}


def process_path(pid):
    h=K.OpenProcess(0x1000,False,pid)
    if not h: return None
    try:
        size=W.DWORD(32768); buf=C.create_unicode_buffer(size.value)
        if K.QueryFullProcessImageNameW(h,0,buf,C.byref(size)):return Path(buf.value)
    finally:K.CloseHandle(h)


def clean_profile(parent):
    final=checked_path(parent/'profile')
    if not final.exists():
        staged=checked_path(parent/('profile-new-'+uuid.uuid4().hex))
        staged.mkdir()
        shutil.copytree(BASE/'SaveGames',staged/'SaveGames')
        if (BASE/'Config').is_dir():shutil.copytree(BASE/'Config',staged/'Config')
        os.rename(staged,final)
    if any(p.resolve()!=p or p.is_symlink() for p in final.rglob('*')):
        raise RuntimeError('独立存档中存在外部链接')
    recovered=restore_missing_primary_saves(BASE/'SaveGames',final/'SaveGames')
    return final,recovered


def is_real_shadow(event):
    return event.get('event')=='shadow-open' and event.get('via')=='NtCreateFile' and event.get('filekind')=='sav' and event.get('status')==0


def legacy_safe_command_line(pid, shadow):
    if not pid or process_path(pid)!=EXE:return False
    raw=subprocess.check_output(['powershell.exe','-NoProfile','-Command',
        f'(Get-CimInstance Win32_Process -Filter "ProcessId = {int(pid)}").CommandLine'],timeout=8,
        creationflags=subprocess.CREATE_NO_WINDOW).decode('mbcs','replace')
    return f'-userdir={shadow}'.lower() in raw.lower() and '-savetouserdir' in raw.lower() and process_path(pid)==EXE


def run(direct=False,resume=None):
    if not EXE.is_file() or sha(EXE)!=EXE_HASH:raise RuntimeError('当前游戏版本不匹配；不会加载 MOD')
    device=frida.get_local_device()
    running=[p.pid for p in device.enumerate_processes() if p.name.lower()=='ace7game.exe']
    if running and (resume is None or running!=[resume]):
        raise RuntimeError('请先关掉现有 AC7；此启动器不会接管普通游戏')
    if resume is not None and running!=[resume]:raise RuntimeError('找不到已启动的独立游戏')
    state=checked_path(STATE_HOME if STATE_HOME is not None else ROOT/'campaign-data');state.mkdir(exist_ok=True)
    catalog=json.loads((ASSET_ROOT/'catalog-native.json').read_text('utf-8'))
    if not isinstance(catalog.get('catalog'),dict) or not isinstance(catalog.get('campaigns'),list) or not isinstance(catalog.get('aircraft'),dict):
        raise RuntimeError('零件目录不匹配')
    profiles,disabled=campaign_profiles(state,catalog['aircraft'])
    cfg={**catalog,'aircraft':{k:catalog['aircraft'][k] for k in profiles},'profiles':profiles,'telemetry':False}
    protected=existing_files(BASE)
    if not any(p.suffix.lower()=='.sav' for p in protected):raise RuntimeError('未找到可复制的存档')
    locklist=[]; session=None; pid=None; proof=False; diagnosed=False
    events=queue.SimpleQueue()
    log=checked_path(state/f'run-{time.time_ns()}.jsonl')
    with log.open('x',encoding='utf-8') as f:
        def report(event):
            f.write(json.dumps(event,ensure_ascii=False)+'\n');f.flush()
        def payload(message,data):
            events.put(message['payload'] if message['type']=='send' else {'event':'script-error','detail':message.get('description','?')})
        def load(data):
            script=session.create_script(data);script.on('message',payload);script.load();return script
        try:
            for p in protected:
                h=K.CreateFileW(str(p),0x80000000,1,None,3,0x80,None)
                if h in (0,INVALID,None):raise RuntimeError('正式存档写入保护失败；取消启动')
                locklist.append(h)
            if protected!=existing_files(BASE):raise RuntimeError('正式存档在启动前已改变')
            shadow,recovered=clean_profile(state)
            report({'event':'portable-profile-ready','recovered_saves':recovered})
            if resume is not None:
                if not safe_command_line(resume,shadow):raise RuntimeError('不能接管不属于该独立战役的游戏')
                pid=resume
            else:
                with winreg.OpenKey(winreg.HKEY_CURRENT_USER,r'Software\Valve\Steam') as key:
                    steam=Path(winreg.QueryValueEx(key,'SteamPath')[0])/'steam.exe'
                flags=[f'-UserDir={shadow}','-SaveToUserDir']
                print('Starting AC7 with a separate campaign save. Do not launch another copy.',flush=True)
                if direct:subprocess.Popen([str(EXE),*flags],cwd=EXE.parent)
                else:subprocess.Popen([str(steam),'-applaunch','502500',*flags])
                # The game may ask Steam to restart it; accept only the verified final command line.
                end=time.monotonic()+180
                while time.monotonic()<end:
                    for process in device.enumerate_processes():
                        if process.name.lower()=='ace7game.exe' and safe_command_line(process.pid,shadow):
                            pid=process.pid;break
                    if pid:break
                    time.sleep(.09)
                if not pid:raise RuntimeError('Steam 没有启动可确认的独立游戏，MOD 未加载')
            print('AC7 started; verifying the protected save redirect.',flush=True)
            session=device.attach(pid)
            sf={'original':str(BASE),'shadow':str(shadow),'action':'observe'}
            guard=load('const config='+json.dumps(sf)+';\n'+(ASSET_ROOT/'shadow_agent.js').read_text('utf-8-sig'))
            if not guard.exports_sync.ready():raise RuntimeError('独立路径保护未成功')
            report({'event':'shadow-ready','pid':pid})
            print('At the title screen, press Enter or A, then enter Campaign > Select Parts.',flush=True)
            runtime=None
            while process_path(pid)==EXE:
                while True:
                    try:event=events.get_nowait()
                    except queue.Empty:break
                    report(event)
                    if event.get('event') in ('runtime-error','script-error','error'):
                        diagnosed=True
                        if runtime:
                            runtime.unload();runtime=None
                    if not proof and not diagnosed and is_real_shadow(event):
                        proof=True
                        runtime=load('const config='+json.dumps(cfg)+';\n'+(ASSET_ROOT/'native_core.js').read_text('utf-8-sig')+
                                     '\n'+(ASSET_ROOT/'native_menu_agent.js').read_text('utf-8-sig'))
                        if not runtime.exports_sync.trust_shadow():raise RuntimeError('隔离检查失败')
                        report({'event':'trusted-mod','build':'campaign-fleet-0.4.0-24slots','airframes':len(profiles),'disabled_profiles':disabled})
                        print('Campaign fleet: 24 slots in 3 pages of 8. F7 cycles pages; a full page advances to the next with room. BODY / ARMS / MISC: 90 each across all pages.',flush=True)
                time.sleep(.15)
        except BaseException as e:
            report({'event':'launcher-error','detail':str(e)})
            if pid and process_path(pid)==EXE:
                report({'event':'close-game-before-releasing-guards'})
                print('本次 MOD 未加载，请关闭当前游戏窗口。期间仍保留正式存档写入保护。',flush=True)
                if NOTIFY_CLOSE is not None:
                    try: NOTIFY_CLOSE()
                    except Exception: pass
                while process_path(pid)==EXE:time.sleep(.25)
            raise
        finally:
            if session:
                try:session.detach()
                except frida.InvalidOperationError:pass
            result={'event':'final','shadow_read':proof,'original_unchanged':existing_files(BASE)==protected,'original_exe_unchanged':sha(EXE)==EXE_HASH}
            report(result)
            for fd in locklist:K.CloseHandle(fd)
            print(json.dumps(result),flush=True)
