// Test-only shadow routing. Native effect instrumentation is off unless separately armed.
'use strict';
const ntdll=Process.getModuleByName('ntdll.dll');
const kb=Process.getModuleByName('kernelbase.dll');
const k32=Process.getModuleByName('kernel32.dll');
const original=config.original.toLowerCase(), shadow=config.shadow;
const leases=[];
let ready=false,calls=0;
const aliases=new Set();
const mode=config.action;
const game=Process.getModuleByName('Ace7Game.exe');
const routingBuild='campaign-save-route-0.3.3';
// AC7 passes a mixed-separator DOS path to its Win32 save commit.
// Win32 canonicalizes it before NtOpenFile, but the final rename destination
// is used by NtSetInformationFile and never passes our object-name hook.
function dosPath(s) {
  return /^[a-z]:[\\/]/i.test(s) ? s.replace(/\//g,'\\') : s;
}
function mapName(s) {
  if(!s) return null;
  let prefix='';
  if(s.startsWith('\\??\\')||s.startsWith('\\\\?\\')) {prefix=s.slice(0,4);s=s.slice(4);}
  const low=s.toLowerCase();
  if(!low.startsWith(original+'\\'))return null;
  const rel=s.slice(original.length);
  if(!/^\\(?:SaveGames|Config)(?:\\|$)/i.test(rel))return null;
  if(rel.includes('..')||rel.includes('/')||rel.includes(':'))throw new Error('unexpected protected path');
  return prefix+shadow+rel;
}
function kind(s) {return s.search(/\.sav$/i)!==-1?'sav':s.search(/\.vdf$/i)!==-1?'vdf':'dir-or-config';}
function swapObject(ptr) {
  if(ptr.isNull())return null;
  const name=ptr.add(16).readPointer();
  if(name.isNull())return null;
  const chars=name.readU16()/2;
  if(chars<3||chars>2048)return null;
  const old=name.add(8).readPointer().readUtf16String(chars);
  const mapped=mapName(old);
  if(mapped===null)return null;
  if(!ptr.add(8).readPointer().isNull())throw new Error('qualified target had unexpected root handle');
  const newbuf=Memory.allocUtf16String(mapped);
  const u=Memory.alloc(16), a=Memory.alloc(48);
  Memory.copy(a,ptr,48);
  u.writeU16(mapped.length*2);u.add(2).writeU16((mapped.length+1)*2);u.add(8).writePointer(newbuf);
  a.add(16).writePointer(u);
  return {a,u,newbuf,type:kind(old)};
}
function savePathKind(s) {
  if (!s) return null;
  let q=s;
  if (q.startsWith('\\??\\')||q.startsWith('\\\\?\\')) q=q.slice(4);
  if (!q.toLowerCase().startsWith(original+'\\savegames\\')) return null;
  return /\\ACE7Save\.sav$/i.test(q) ? 'campaign-save' : kind(q);
}
function attachWideFileOperation(modules,name,indices,mustFind) {
  let found=false;
  for (const module of modules) {
    const p=module.findExportByName(name);
    if(!p) continue;
    found=true;
    const key=p.toString();
    if(aliases.has(key)) continue;
    aliases.add(key);
    leases.push(Interceptor.attach(p,{
      onEnter(args) {
        this.routed=[];
        try {
          // Map the source and destination as a pair before applying either.
          const plans=[];
          for(const i of indices) {
            if(args[i].isNull())continue;
            const old=dosPath(args[i].readUtf16String());
            const mapped=mapName(old);
            if(mapped!==null) plans.push({i, buffer:Memory.allocUtf16String(mapped), type:savePathKind(old)});
          }
          this.routed=plans;
          for(const plan of plans) args[plan.i]=plan.buffer;
        } catch(e) {
          send({event:'error',at:name,detail:String(e)});
        }
      },
      onLeave(ret) {
        const types=this.routed.filter(plan=>plan.type!==null);
        if(types.length===0) return;
        const ok=ret.toInt32()!==0;
        const lastError=this.lastError;
        send({event:'shadow-commit',api:name,ok,win32:ok?0:lastError,
              redirected:types.map(plan=>({arg:plan.i,filekind:plan.type}))});
        this.lastError=lastError;
      }
    }));
  }
  if (mustFind && !found) throw new Error('missing required save operation: '+name);
}
try {
  for(const [name,idx] of [['NtCreateFile',2],['NtOpenFile',2],['NtQueryAttributesFile',0],['NtQueryFullAttributesFile',0],['NtDeleteFile',0]]) {
    leases.push(Interceptor.attach(ntdll.getExportByName(name),{
      onEnter(args){
        try {
          this.route=swapObject(args[idx]);
          if(this.route)args[idx]=this.route.a;
        } catch(e) {send({event:'error',at:name,detail:String(e)});}
      },
      onLeave(ret) {
        if(this.route && (++calls<65 || this.route.type==='sav'))
          send({event:'shadow-open',via:name,filekind:this.route.type,status:ret.toInt32()});
      }
    }));
  }
  // AC7 imports DeleteFileW and MoveFileW. MoveFileW normally enters
  // MoveFileWithProgressW, not MoveFileExW. Route both public entry forms.
  attachWideFileOperation([k32,kb],'DeleteFileW',[0],true);
  attachWideFileOperation([k32,kb],'MoveFileW',[0,1],true);
  attachWideFileOperation([kb,k32],'MoveFileWithProgressW',[0,1],true);
  for(const [name,indices] of [['MoveFileExW',[0,1]],['ReplaceFileW',[0,1,2]],['CopyFileW',[0,1]],['CopyFileExW',[0,1]]]) {
    attachWideFileOperation([kb],name,indices,false);
  }
  ready=true;
  send({event:'ready',hooks:leases.length,build:routingBuild});
} catch(e) {send({event:'error',at:'init',detail:String(e)});}
rpc.exports={ready(){return ready;}};

