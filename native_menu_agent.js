'use strict';

const exe=Process.getModuleByName('Ace7Game.exe');
const base=exe.base, at=r=>base.add(r), nil=ptr(0);
const gameThreads=new Map(), sorties=new Map(), preparations=new Map();
const allowMission=new Set(config.campaigns), ownedLimit=1024;
let fatal=false, screen=null, keyHeld=false, pendingFlip=false, shadowTrusted=false, historyCounter=0, lastFlip=0;
let devSelection=null;
const telemetry=config.telemetry===true;
const active=(state)=>state && !fatal && shadowTrusted && now()-state.touched<240;
const now=()=>Date.now();
const rel=p=>p.sub(base).toInt32();
const event=(type,rest={})=>send(Object.assign({event:type},rest));
const fail=(where,e)=>{if(!fatal)event('runtime-error',{where,detail:String(e),stack:telemetry?e.stack:undefined});fatal=true;};
function signature(r,bytes){
    const got=new Uint8Array(at(r).readByteArray(bytes.length));
    return bytes.every((x,i)=>x===got[i]);
}

// This is a single Steam build. No nearest-match fallback or on-disk patches.
for (const [n,b] of [
    [0x6cf950,[0x40,0x56,0x48,0x83,0xec,0x40]],
    [0x3d0d40,[0x48,0x89,0x5c,0x24,0x08,0x57]],
    [0x3cea90,[0x4c,0x63,0x89,0x14,0x05,0x00,0x00]],
    [0x3cb240,[0x48,0x89,0x74,0x24,0x20]],
    [0x6eae70,[0x48,0x85,0xc9,0x0f,0x84]],
    [0x84ee40,[0x48,0x89,0x54,0x24,0x10]],
    [0x84f740,[0x8b,0x0e,0x85,0xc9,0x0f,0x8e]],
    [0x3cc850,[0x48,0x89,0x5c,0x24,0x08]],
]) if (!signature(n,b)) throw Error('unexpected local code at '+n.toString(16));

const native=(r,res,args)=>new NativeFunction(at(r),res,args);
const api=(m,n,res,args)=>new NativeFunction(Process.getModuleByName(m).getExportByName(n),res,args);
const setTextFn=new Map(), textInputs=new Map(), visibilityFns=new Map();
const makeName=native(0xa4ade0,'pointer',['pointer','pointer','int']);
const lookupWidget=native(0x138c8c0,'pointer',['pointer','pointer']);
const literalText=native(0x9d2650,'pointer',['pointer','pointer']);
const eqUpdate=native(0x6cef80,'void',['pointer']);
const stockToggle=native(0x3d0d40,'uint8',['pointer','int']);
const renderParts=native(0x6eae70,'void',['pointer','pointer','uint8','uint8']);
const winFocus=api('user32.dll','GetForegroundWindow','pointer',[]);
const winOwner=api('user32.dll','GetWindowThreadProcessId','uint',['pointer','pointer']);
const getKey=api('user32.dll','GetAsyncKeyState','int16',['int']);
const openWrite=api('kernelbase.dll','CreateFileW','pointer',['pointer','uint','uint','pointer','uint','uint','pointer']);
const writeBytes=api('kernelbase.dll','WriteFile','int',['pointer','pointer','uint','pointer','pointer']);
const flush=api('kernelbase.dll','FlushFileBuffers','int',['pointer']);
const close=api('kernelbase.dll','CloseHandle','int',['pointer']);
const rename=api('kernelbase.dll','MoveFileExW','int',['pointer','pointer','uint']);
const winPid=Memory.alloc(4);
const profileTargets=new Map();
const invalidHandle=ptr('0xffffffffffffffff');
const names=new Map();

function save(plane,text){
    if (!shadowTrusted || fatal) throw Error('unsafe save context');
    if (!screen || screen.plane!==plane || campaignPlane(screen.gi)!==plane)throw Error('aircraft changed before commit');
    let target=profileTargets.get(plane);
    if(!target){
        const info=config.profiles[plane];
        if(!info)throw Error('missing private campaign profile');
        target={sidecar:Memory.allocUtf16String(info.file),tempPath:Memory.allocUtf16String(info.pending)};
        profileTargets.set(plane,target);
    }
    const {sidecar,tempPath}=target;
    const data=Memory.allocUtf8String(text), written=Memory.alloc(4);
    const h=openWrite(tempPath,0x40000000,0,nil,2,0x80,nil);
    if (h.isNull()||h.equals(invalidHandle)) throw Error('cannot open private temporary file');
    try {
        if (!writeBytes(h,data,text.length,written,nil) || written.readU32()!==text.length || !flush(h))
            throw Error('cannot write private loadout');
    } finally {close(h);}
    if(!rename(tempPath,sidecar,9)) throw Error('cannot replace private loadout');
}
const fleet=new FleetBooks(config.catalog,config.aircraft,id=>config.profiles[id].existing,save);
const incompatibleProfiles=new Set();

function isClass(obj,nativeClass) {
    if (obj.isNull() || nativeClass.isNull()) return false;
    const priv=obj.add(0x10).readPointer();
    if (priv.isNull()) return false;
    const index=nativeClass.add(0x90).readS32(), actual=priv.add(0x90).readS32();
    if (index<0 || index>64 || actual<index || actual>96)return false;
    return priv.add(0x88).readPointer().add(index*8).readPointer().equals(nativeClass.add(0x88));
}
function worldGI(){
    const world=at(0x3cbdd88).readPointer();
    return world.isNull()?nil:world.add(0x140).readPointer();
}
function gameMode(){
    const p=at(0x3a5f378).readPointer();
    return p.isNull()?null:p.add(0x1e0).readU8();
}
function campaignPlane(gi){
    if(gi.isNull()||!gi.equals(worldGI())||!isClass(gi,at(0x3a81f78).readPointer())||
       !allowMission.has(gi.add(0x4d8).readS32())||gameMode()!==0)return null;
    const plane=gi.add(0x4dc).readS32();
    return fleet.supports(plane)&&!incompatibleProfiles.has(plane)?plane:null;
}
function ownedParts(gi){
    const save=gi.add(0x5f8).readPointer();
    if(save.isNull())throw Error('game save is not open');
    const count=save.add(0x2c8).readS32(), max=save.add(0x2cc).readS32(), source=save.add(0x2c0).readPointer();
    if(count<0||count>ownedLimit||max<count||max>8192||(count && source.isNull()))throw Error('unknown owned-parts layout');
    const ids=new Set();
    for(let i=0;i<count;i++){
        const id=source.add(i*4).readS32();
        if(config.catalog[id]) ids.add(id);
    }
    return ids;
}
function stockParts(gi){
    const n=gi.add(0x514).readS32(), out=[];
    if(n<0||n>8)throw Error('unknown stock slot count');
    for(let i=0;i<n;i++){const id=gi.add(0x4f4+i*4).readS32();out.push(id===-1?0:id);}
    return out;
}
function named(w,label){
    if(w.isNull())return nil;
    if(!names.has(label)){
        const name=Memory.alloc(8);
        makeName(name,Memory.allocUtf16String(label),1);names.set(label,name);
    }
    return lookupWidget(w,names.get(label));
}
function setLabel(title,text){
    if (!isClass(title,at(0x3c921b8).readPointer())) throw Error('native TitleText did not resolve');
    const target=title.readPointer().add(0x280).readPointer();
    if(rel(target)<0x1350000 || rel(target)>0x13e0000)throw Error('unknown text method');
    const key=target.toString();
    if (!setTextFn.has(key))setTextFn.set(key,new NativeFunction(target,'void',['pointer','pointer']));
    let input=textInputs.get(text);
    if(!input){
        const wide=Memory.allocUtf16String(text), str=Memory.alloc(16);
        str.writePointer(wide);str.add(8).writeS32(text.length+1);str.add(12).writeS32(text.length+1);
        if(textInputs.size>=192)textInputs.delete(textInputs.keys().next().value);
        input={wide,str};textInputs.set(text,input);
    }
    const ft=Memory.alloc(24);
    // The original BP thunk uses a by-value FText temp and the native setter consumes it.
    literalText(ft,input.str);setTextFn.get(key)(title,ft);
}

function inputFlip(){
    const wnd=winFocus();
    const fg=!wnd.isNull() && winOwner(wnd,winPid)!==0 && winPid.readU32()===Process.id;
    const down=fg && (getKey(0x76)&0x8000)!==0; // F7
    const flip=down&&!keyHeld;
    keyHeld=down;
    return flip;
}
const msgApi=Process.getModuleByName('user32.dll').findExportByName('PeekMessageW');
if(msgApi)Interceptor.attach(msgApi,{
    onEnter(args){if(active(screen) && (args[4].toInt32()&1) && !args[0].isNull())this.message=args[0];},
    onLeave(result){
        if(!this.message||result.isNull())return;
        const m=this.message;
        if (m.add(8).readU32()===0x100 && m.add(0x10).readU32()===0x76 && !(m.add(0x18).readU32()&0x40000000)) {
            const fg=winFocus();
            if(!fg.isNull() && winOwner(fg,winPid)!==0 && winPid.readU32()===Process.id)pendingFlip=true;
        }
    }
});
function previewFrom(s,source){
    const copy=Memory.alloc(0x38);
    if(source)Memory.copy(copy,source,0x38);
    copy.writeS32(s.plane);
    // This small renderer displays committed parts. The stock hover preview and first-page
    // capacity must never be mistaken for the authoritative three-page budget.
    copy.add(0xc).writeS32(-1);
    const ids=s.book.pageSlots().filter(Boolean);
    for(let i=0;i<8;i++)copy.add(0x10+i*4).writeS32(ids[i]??-1);
    copy.add(0x30).writeS32(ids.length);
    return copy;
}
// Compact summary is also used outside the picker. Only draw for a verified
// campaign, its currently selected model, and the compact UMG widget class.
// This branch does not need a live picker widget, including on cold entry.
let compactClassName=null, lastSummary='',lastSummaryError='';
function compactPartsPane(pane){
    if(!compactClassName){
        compactClassName=Memory.alloc(8);
        makeName(compactClassName,Memory.allocUtf16String('HangarAircraftPartsInfoSlot_C'),1);
    }
    const cls=pane.add(0x10).readPointer();
    return !cls.isNull() && cls.add(0x18).readU32()===compactClassName.readU32() &&
        cls.add(0x1c).readU32()===compactClassName.add(4).readU32();
}
function standbyDraw(plane,model,pane){
    if(plane===null || !fleet.matchesModel(plane,model,config.baseModels) || !compactPartsPane(pane))return null;
    const b=fleet.forPlane(plane);
    if(!b.saved)return null;
    const view=b.standbyView(ownedParts(worldGI()));
    // Resolve ALL text targets before presenting anything. No writes into GI,
    // aircraft data, sidecars, or old picker widgets.
    const title=named(named(pane,'PartsTotal'),'PartsLabelTotal');
    const rows=['Body','Arms','Misc'].map(tag=>{
        const row=named(pane,'PartsSlot'+tag);
        return [named(row,'TotalSlot'),named(row,'MaxSlot')];
    });
    if(title.isNull()||rows.some(pair=>pair.some(label=>label.isNull())))return null;
    return {view,title,rows,plane,model};
}
function standbyPreview(source,view){
    const copy=Memory.alloc(0x38);Memory.copy(copy,source,0x38);
    copy.add(0xc).writeS32(-1);
    for(let i=0;i<8;i++)copy.add(0x10+i*4).writeS32(view.icons[i]??-1);
    copy.add(0x30).writeS32(view.icons.length);
    return copy;
}
function standbyLabels(draw){
    const {view,title,rows,plane}=draw;
    const more=view.extra?' | +'+view.extra:'';
    setLabel(title,'[ PARTS '+view.count+'/'+SLOT_COUNT+more+' ]');
    rows.forEach(([used,max],i)=>{
        setLabel(used,String(view.costs[i]).padStart(2,'0'));
        setLabel(max,String(CATEGORY_LIMITS[i]));
    });
    const stamp=[plane,view.count,...view.costs,...view.icons].join(',');
    if(stamp!==lastSummary){
        lastSummary=stamp;
        event('standby-parts',{plane,shown:view.icons,total:view.count,extra:view.extra,costs:view.costs});
    }
}
function summaryWarning(e){
    const detail=String(e);
    if(detail!==lastSummaryError){lastSummaryError=detail;event('standby-ui-warning',{detail});}
}
const budgetWidgets=[['Body','BODY'],['Arms','ARMS'],['Misc','MISC']];
let maskedGauge=null;
// Only the three decorative stock meters in THIS private aircraft-selection widget.
// The normal native renderer uses this shared UWidget operation for its text and separators.
// Do not invoke unknown panel overrides, and never hold a raw child after the draw.
function legacyMeter(gauge,reference,tag,visibility){
    const box=named(gauge,'PartsGauge'+tag);
    if(box.isNull()||reference.isNull())return false;
    const target=box.readPointer().add(0x240).readPointer();
    const sibling=reference.readPointer().add(0x240).readPointer();
    if(!target.equals(sibling)||rel(target)<0x1320000||rel(target)>0x13f0000)return false;
    const k=target.toString();
    if(!visibilityFns.has(k))visibilityFns.set(k,new NativeFunction(target,'void',['pointer','uint8']));
    visibilityFns.get(k)(box,visibility);return true;
}
function stockMetersAgain(gauge){
    if(!maskedGauge||!gauge.equals(maskedGauge))return;
    for(const [tag] of budgetWidgets){
        const reference=named(gauge,'PartsLabel'+tag);
        if(!reference.isNull())legacyMeter(gauge,reference,tag,0);
    }
    maskedGauge=null;
}
function paintCampaignBudget(s,gauge){
    const total=named(gauge,'PartsTotal'), title=named(total,'PartsLabelTotal');
    if(title.isNull())throw Error('private parts header missing');
    const view=s.book.budgetView();
    let meters=0;
    paintBudgetRows(view,{
        header:t=>setLabel(title,t),
        row:(i,r)=>{
            const tag=budgetWidgets[i][0], group=named(gauge,'PartsSlot'+tag);
            const used=named(group,'TotalSlot'),max=named(group,'MaxSlot'),label=named(gauge,'PartsLabel'+tag);
            if(used.isNull()||max.isNull()||label.isNull())throw Error('missing native '+tag+' cost text');
            setLabel(used,r.numerator);setLabel(max,r.denominator);setLabel(label,r.name+' ['+r.meter+']');
            if(legacyMeter(gauge,label,tag,2)){meters++;maskedGauge=gauge;}
        }
    });
    if(!s.costsReported){
        s.costsReported=true;
        event('budget-ui',{plane:s.plane,used:view.rows.map(r=>r.used),caps:CATEGORY_LIMITS,legacyMetersHidden:meters});
    }
}
function campaignPane(s){
    const info=named(s.widget,'AircraftWeaponInformation'), gauge=named(info,'HangarAircraftPartsInfoGauge');
    if(gauge.isNull())throw Error('native parts gauge not found');
    return gauge;
}
function refresh(s){
    const gauge=campaignPane(s);s.inManualPaint=true;
    try{renderParts(gauge,previewFrom(s,null),0,0);eqUpdate(s.widget);paintCampaignBudget(s,gauge);}
    finally{s.inManualPaint=false;}
    if(telemetry)event('pane-updated',{plane:s.plane,page:s.book.page+1,count:s.book.pageSlots().filter(Boolean).length});
}
function markChanged(s){s.dirty=true;}
function pageChanged(s,reason){
    markChanged(s);
    event('page',{plane:s.plane,page:s.book.page+1,slots:s.book.pageSlots(),reason});
}

Interceptor.attach(at(0x6cf950),{
    onEnter(args){
        if(fatal||!shadowTrusted)return;
        try {
            const w=args[0];
            if(w.add(0x3b0).readU8()!==1 || w.add(0x3c5).readU8()!==0 || !isClass(w,at(0x3a775f0).readPointer()))return;
            const n=w.add(0x4e8).readS32(), gi=w.add(0x290).readPointer();
            if(n<=0||n>512||gi.isNull())return;
            if(telemetry && (!screen||!screen.loggedMode)) {
                if (lastModeLog!==gameMode()) {lastModeLog=gameMode();event('mode-probe',{mode:lastModeLog,mission:gi.add(0x4d8).readS32(),plane:gi.add(0x4dc).readS32()});}
            }
            const plane=campaignPlane(gi);
            if(plane===null)return;
            const book=fleet.forPlane(plane), mission=gi.add(0x4d8).readS32();
            const same=screen&&screen.plane===plane&&screen.mission===mission&&screen.widget.equals(w)&&screen.gi.equals(gi);
            if(!active(screen)||!same){
                const previous=same?book.page:0;
                const owned=ownedParts(gi), stock=stockParts(gi);
                try{book.open(stock,owned);}catch(e){
                    incompatibleProfiles.add(plane);screen=null;event('aircraft-profile-skipped',{plane,reason:String(e)});return;
                }
                book.setPage(previous);
                const autoOnEntry=!same&&book.advanceIfPageFull();
                screen={widget:w,gi,plane,mission,book,thread:this.threadId,touched:now(),dirty:true,preview:null,loggedMode:true,changed:false,autoAdvancePending:false};
                pendingFlip=false;devSelection=null;
                event('menu-ready',{plane,airframe:config.aircraft[plane],page:book.page+1,slots:book.slots.slice(),caps:CATEGORY_LIMITS,owned:telemetry?[...owned]:owned.size,stock});
                if(autoOnEntry)pageChanged(screen,'page-already-full');
                // Prevent an F7 held prior to entering the menu from flipping on its first frame.
                keyHeld=(getKey(0x76)&0x8000)!==0;
            }
            screen.touched=now();this.state=screen;gameThreads.set(this.threadId,screen);
            const wantFlip=inputFlip()||pendingFlip;
            pendingFlip=false;
            if(wantFlip&&now()-lastFlip>180){lastFlip=now();book.flip();pageChanged(screen,'manual');}
            if(telemetry && devSelection!==null && !screen.force){
                const request=devSelection;devSelection=null;
                const items=w.add(0x4e0).readPointer();
                for(let i=0;i<n;i++)if(items.add(i*4).readS32()===request){
                    this.oldCursor=w.add(0x2f0).readS32();
                    w.add(0x2f0).writeS32(i);
                    screen.force=true;
                    break;
                }
                if(!screen.force)event('dev-unavailable',{part:request});
            }
        } catch(e){fail('menu',e);}
    },
    onLeave(){
        if(this.state){
            const s=this.state;gameThreads.delete(this.threadId);
            if(this.oldCursor!==undefined){s.force=false;s.widget.add(0x2f0).writeS32(this.oldCursor);}
            const auto=s.autoAdvancePending;s.autoAdvancePending=false;
            if(!fatal && s===screen && s.dirty){
                try{
                    if(s.widget.add(0x3b0).readU8()!==1||s.widget.add(0x3c5).readU8()!==0||
                       campaignPlane(s.gi)!==s.plane||s.gi.add(0x4d8).readS32()!==s.mission)return;
                    // The stock picker has finished handling the confirmed edit on the old page.
                    if(auto&&s.book.advanceIfPageFull())pageChanged(s,'page-filled');
                    s.dirty=false;refresh(s);
                }catch(e){fail('refresh',e);}
            }
        }
    }
});
let lastModeLog=undefined;

if(telemetry)Interceptor.attach(at(0x61e020),{
    onEnter(args){
        const s=gameThreads.get(this.threadId);
        this.fire=!!(s&&s.force&&this.returnAddress.equals(at(0x6cfa33))&&args[0].equals(s.widget));
    },
    onLeave(ret){if(this.fire)ret.replace(1);}
});

function belongs(inv,gi,start=0x6cddf0,end=0x6d0b20){
    const source=rel(inv.returnAddress);
    return active(screen) && screen.thread===inv.threadId && source>=start&&source<end && gi.equals(screen.gi) &&
      gi.add(0x4dc).readS32()===screen.plane && gameMode()===0;
}
for (const [r,adjust] of [
    [0x3cea90,(book,id)=>book.pageSlots().includes(id)],
    [0x3cb240,(book,id)=>book.propose(id).ok],
]) Interceptor.attach(at(r),{
    onEnter(args){if(belongs(this,args[0])){this.part=args[1].toInt32();this.picker=screen;}},
    onLeave(ret){if(this.picker&&this.picker===screen&&!fatal)ret.replace(adjust(this.picker.book,this.part)?1:0);}
});

Interceptor.replace(at(0x3d0d40),new NativeCallback(function(gi,id){
    if(!this.returnAddress || !this.returnAddress.equals(at(0x6cfa8c)) || !belongs(this,gi) || !gameThreads.has(this.threadId))
        return stockToggle(gi,id);
    try {
        const s=gameThreads.get(this.threadId);
        if(campaignPlane(gi)!==s.plane)return 0;
        const book=s.book;
        // A part must also have passed the original native picker/row gating before reaching this call.
        const result=book.toggle(id);
        if(!result.ok){if(telemetry)event('toggle-rejected',{id,reason:result.why});return 0;}
        s.changed=true;markChanged(s);
        if(result.kind==='equip')s.autoAdvancePending=true;
        event('slot-edit',{plane:s.plane,part:id,kind:result.kind,slot:result.slot,page:book.page+1,slots:book.slots.slice(),used:book.budgetView().rows.map(x=>x.used)});
        return 1;
    }catch(e){fail('toggle',e);return 0;}
},'uint8',['pointer','int']));

// These original follow-up calls edit a second menu selection structure. A mod action must not put its parts into it.
for(const [r,caller] of [[0x6ce2c0,0x6cfadd],[0x6cfba0,0x6cfaf1]]) {
    const stock=native(r,'void',['pointer','int']);
    Interceptor.replace(at(r),new NativeCallback(function(p,id){
        const s=gameThreads.get(this.threadId);
        if(s && s.changed && this.returnAddress && this.returnAddress.equals(at(caller))){s.changed=false;return;}
        stock(p,id);
    },'void',['pointer','int']));
}

Interceptor.attach(at(0x6eae70),{
    onEnter(args){
        if(args[0].isNull()||args[1].isNull()||(screen&&screen.inManualPaint))return;
        const from=rel(this.returnAddress);
        if(from!==0x6ee612 && from!==0x6eecad)return;
        if(!shadowTrusted||fatal)return;
        try {
            const gi=worldGI(),plane=campaignPlane(gi);
            const draw=standbyDraw(plane,args[1].readS32(),args[0]);
            if(draw){
                this.privatePreview=standbyPreview(args[1],draw.view);
                this.standby=draw;args[1]=this.privatePreview;args[2]=ptr(0);
                return;
            }
        } catch(e){summaryWarning(e);return;}
        try {
            const s=screen, pane=args[0];
            if(!active(s)||s.thread!==this.threadId||campaignPlane(s.gi)!==s.plane||
                !fleet.matchesModel(s.plane,args[1].readS32(),config.baseModels)||s.widget.add(0x3b0).readU8()!==1||
                s.widget.add(0x3c5).readU8()!==0||!campaignPane(s).equals(pane)){
                stockMetersAgain(pane);return;
            }
            const first=s.preview===null;s.preview={pane,time:now()};
            this.privatePreview=previewFrom(s,args[1]);args[1]=this.privatePreview;args[2]=ptr(0);
            this.drawState=s;this.drawPane=pane;
            if(first&&telemetry)event('preview-bound',{from,plane:s.plane,count:s.book.pageSlots().filter(Boolean).length});
        } catch(e){fail('preview',e);}
    },
    onLeave(){
        if(this.standby){
            try {if(!fatal&&shadowTrusted&&campaignPlane(worldGI())===this.standby.plane)
                standbyLabels(this.standby);}
            catch(e){summaryWarning(e);}
            return;
        }
        const s=this.drawState;
        if(!s||s!==screen||fatal||!shadowTrusted)return;
        try{if(campaignPlane(s.gi)===s.plane)paintCampaignBudget(s,this.drawPane);}
        catch(e){fail('budget draw',e);}
    }
});

// Sortie path: use one ephemeral array; leave the game's fixed-size arrays and saved records unchanged.
function fullStats(comp){
    const values={};
    for(const [enabled,first,label] of [[0x8c,0x1bc,'abs'],[0xb3c,0xc6c,'rel']])
        for(let i=1;i<152;i++)if(comp.add(enabled+i).readU8())values[label+':'+i]=comp.add(first+4*i).readFloat();
    return values;
}
function deltaStats(a,b){return Object.keys(b).filter(k=>!Object.prototype.hasOwnProperty.call(a,k)||a[k]!==b[k]);}

Interceptor.attach(at(0x3cc850),{
    onEnter(args){
        const from=rel(this.returnAddress);
        if(from!==0x811e7b && from!==0x811e5a)return;
        preparations.set(this.threadId,{from,gi:args[0],local:args[2].isNull(),time:now()});
        if(telemetry)event('sortie-source',{from,local:args[2].isNull()});
    }
});
Interceptor.attach(at(0x84ee40),{
    onEnter(args){
        if(!this.returnAddress.equals(at(0x811f59)))return;
        try {
            const stage=preparations.get(this.threadId);preparations.delete(this.threadId);
            if (args[1].isNull()) return;
            const p=args[1].readS32(), gi=worldGI(), n=args[1].add(0x20).readS32();
            const found=stage && now()-stage.time<3000 && stage.from===0x811e7b && stage.local && gi.equals(stage.gi);
            const selected=found&&shadowTrusted&&!fatal?campaignPlane(gi):null;
            const qualifies=fleet.matchesModel(selected,p,config.baseModels) && n>=0 && n<=8;
            if(telemetry)event('sortie-check',{plane:p,qualifies:!!qualifies,mode:gameMode(),n,source:stage?stage.from:null});
            if(!qualifies)return;
            const owned=ownedParts(gi);let parts;
            try{parts=fleet.forPlane(selected).forSortie(owned);}catch(e){
                incompatibleProfiles.add(selected);event('aircraft-profile-skipped',{plane:selected,reason:String(e)});return;
            }
            if(parts===null)return;
            const ids=Memory.alloc(parts.length*4), first=Memory.alloc(32), subset=parts.filter(Boolean).slice(0,8), c=Memory.alloc(0x28);
            Memory.copy(c,args[1],0x28);
            for(let i=0;i<parts.length;i++)ids.add(i*4).writeS32(parts[i]||-1);
            for(let i=0;i<8;i++)first.add(i*4).writeS32(subset[i]||-1);
            c.add(0x18).writePointer(first);c.add(0x20).writeS32(subset.length);c.add(0x24).writeS32(8);
            this.current={plane:selected,obj:args[0],ids,first,c,parts,seen:[],perPart:[],seq:++historyCounter,previous:null};
            sorties.set(this.threadId,this.current);args[1]=c;
        } catch(e){fail('sortie',e);}
    },
    onLeave(){
        if(!this.current)return;
        const c=this.current;sorties.delete(this.threadId);
        try {
            const final=telemetry?fullStats(c.obj):{};
            if(telemetry && c.previous)c.perPart.push({id:c.previous.part,keys:deltaStats(c.previous.stats,final)});
            if(c.seen.length!==SLOT_COUNT || c.parts.some((id,i)=>(id||-1)!==c.seen[i]))throw Error('unexpected applied part slots or order');
            event('sortie-applied',{plane:c.plane,airframe:config.aircraft[c.plane],seq:c.seq,ids:c.seen,perPart:telemetry?c.perPart:undefined,stats:telemetry?final:undefined});
        }catch(e){fail('effect',e);}
    }
});
Interceptor.attach(at(0x84f740),function(){
    const c=sorties.get(this.threadId);
    if(!c||!c.obj.equals(this.context.rbx))return;
    try {
        if(!c.seen.length) {
            if(c.obj.add(0x48).readU8()!==0||this.context.rbp.toInt32()!==8||!this.context.rsi.equals(c.obj.add(0x4c)))return;
            this.context.rsi=c.ids;this.context.rbp=ptr(c.parts.length);
        }
        const id=this.context.rsi.readS32();c.seen.push(id);
        if(telemetry){
            const stats=fullStats(c.obj);
            if(c.previous)c.perPart.push({id:c.previous.part,keys:deltaStats(c.previous.stats,stats)});
            c.previous={part:id,stats};
        }
    } catch(e){fail('iteration',e);}
});

rpc.exports={
    trustShadow(){shadowTrusted=true;return true;},
    status(){return {fatal,trusted:shadowTrusted,menu:!!active(screen),plane:screen?screen.plane:null,page:screen?screen.book.page+1:null,mode:gameMode()};},
    devFlip(){if(!telemetry||!active(screen))return false;pendingFlip=true;return true;},
    devSelect(id){
        if(!telemetry||!active(screen)||!Number.isInteger(id)||!screen.book.owned.has(id)||devSelection!==null)return false;
        devSelection=id;return true;
    },
};
event('runtime-ready',{build:'campaign-fleet-0.4.0-24slots',airframes:fleet.allowed.size,slots:SLOT_COUNT,pages:PAGE_COUNT,caps:CATEGORY_LIMITS});
