// Test-only shadow routing. Native effect instrumentation is off unless separately armed.
'use strict';
const ntdll=Process.getModuleByName('ntdll.dll');
const kb=Process.getModuleByName('kernelbase.dll');
const original=config.original.toLowerCase(), shadow=config.shadow;
const leases=[];
let ready=false,calls=0;
const aliases=new Set();
const mode=config.action;
const game=Process.getModuleByName('Ace7Game.exe');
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
  // Win32 rename destination routes to the shadow as well.
  for(const [name,indices] of [['MoveFileExW',[0,1]],['ReplaceFileW',[0,1,2]],['CopyFileW',[0,1]],['CopyFileExW',[0,1]]]) {
    const p=kb.findExportByName(name); if(!p) continue;
    const key=p.toString(); if(aliases.has(key))continue; aliases.add(key);
    leases.push(Interceptor.attach(p,{onEnter(args){
      this.buffers=[];
      for(const i of indices){
        try {if(args[i].isNull())continue;
          const mapped=mapName(args[i].readUtf16String());
          if(mapped!==null) {const v=Memory.allocUtf16String(mapped);this.buffers.push(v);args[i]=v;}
        }catch(e){send({event:'error',at:name,detail:String(e)});}
      }
    }}));
  }
  ready=true;
  send({event:'ready',hooks:leases.length});
} catch(e) {send({event:'error',at:'init',detail:String(e)});}
rpc.exports={ready(){return ready;}};

