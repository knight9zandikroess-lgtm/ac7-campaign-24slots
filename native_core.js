'use strict';

const PAGE_SIZE=8, PAGE_COUNT=3, SLOT_COUNT=PAGE_SIZE*PAGE_COUNT, LEGACY_SLOT_COUNT=16, LEGACY_F22_ID=110;
const validPlane=id=>Number.isSafeInteger(id)&&id>0&&id<4096;
// Per campaign airframe, not a pool of 270 and not a fresh budget per page.
const CATEGORY_NAMES=Object.freeze(['BODY','ARMS','MISC']);
const CATEGORY_LIMITS=Object.freeze([90,90,90]);
const validSlots=(ids,size=SLOT_COUNT)=>Array.isArray(ids) && ids.length===size &&
    Array.from(ids).every(id=>Number.isInteger(id)&&id>=0&&id<=4096);

function decode(text,plane=LEGACY_F22_ID) {
    if (typeof text!=='string' || text.length>4096) throw Error('invalid profile length');
    const obj=JSON.parse(text);
    if (!obj || Object.keys(obj).sort().join()!=='mode,plane,slots,version' ||
        !validPlane(plane) || obj.plane!==plane || obj.mode!=='campaign' ||
        !(obj.version===2 && validSlots(obj.slots) || obj.version===1 && validSlots(obj.slots,LEGACY_SLOT_COUNT)))
        throw Error('invalid campaign airframe profile');
    // A legacy layout is only expanded in memory. Reading a plane must not write a profile.
    return obj.slots.concat(Array(SLOT_COUNT-obj.slots.length).fill(0));
}
function encode(ids,plane=LEGACY_F22_ID) {
    if (!validSlots(ids)||!validPlane(plane)) throw Error('invalid slot vector or airframe');
    return JSON.stringify({version:2,plane,mode:'campaign',slots:ids})+'\n';
}

class SlotBook {
    constructor(catalog, commit, text, plane=LEGACY_F22_ID) {
        if(!validPlane(plane))throw Error('invalid airframe');
        this.plane=plane;
        this.catalog=catalog;
        this.commit=commit;
        this.saved=text===null ? null : decode(text,plane);
        this.reset();
    }
    reset(){this.owned=null; this.page=0; this.slots=null;}
    totals(ids, owned) {
        if (!validSlots(ids)) throw Error('invalid slot vector');
        const counts=[0,0,0], parts=new Set(), groups=new Set();
        for (const id of ids) {
            if (id===0) continue;
            const r=this.catalog[id];
            if (!r || !owned.has(id)) throw Error('not-owned');
            if (parts.has(id)) throw Error('duplicate');
            if (groups.has(r.group)) throw Error('group');
            if (!Number.isInteger(r.cat)||r.cat<0||r.cat>=CATEGORY_LIMITS.length||
                !Number.isSafeInteger(r.cost)||r.cost<0) throw Error('invalid part cost');
            if ((counts[r.cat]+=r.cost)>CATEGORY_LIMITS[r.cat]) throw Error('capacity');
            parts.add(id); groups.add(r.group);
        }
        return counts;
    }
    open(stock, owned){
        this.reset();
        if (!Array.isArray(stock) || stock.length>PAGE_SIZE) throw Error('invalid stock page');
        const slots=this.saved ? this.saved.slice() : [...stock,...Array(SLOT_COUNT-stock.length).fill(0)];
        this.totals(slots,owned);
        this.slots=slots; this.owned=owned;
    }
    setPage(index){
        if(!this.slots)throw Error('inactive');
        if(!Number.isInteger(index)||index<0||index>=PAGE_COUNT)throw Error('invalid page');
        return this.page=index;
    }
    flip(){return this.setPage((this.page+1)%PAGE_COUNT);}
    advanceIfPageFull(){
        if(!this.slots||this.pageSlots().includes(0))return false;
        for(let offset=1;offset<PAGE_COUNT;offset++){
            const page=(this.page+offset)%PAGE_COUNT, start=page*PAGE_SIZE;
            if(this.slots.slice(start,start+PAGE_SIZE).includes(0)){this.setPage(page);return true;}
        }
        return false; // all 24 occupied: keep the page the player just edited
    }
    pageSlots(){if (!this.slots) throw Error('inactive'); const p=this.page*PAGE_SIZE;return this.slots.slice(p,p+PAGE_SIZE);}
    // Standby is not the editor: use the committed model even on a cold entry,
    // never call open(), toggle(), flip() or the profile writer from a redraw.
    standbyView(owned){
        if(this.saved===null)return null;
        const costs=this.totals(this.saved,owned), parts=this.saved.filter(Boolean);
        return {icons:parts.slice(0,PAGE_SIZE),costs,count:parts.length,extra:Math.max(0,parts.length-PAGE_SIZE)};
    }
    budgetView(){
        if(!this.slots)throw Error('inactive');
        const totals=this.totals(this.slots,this.owned);
        return {
            header:'[ PARTS '+(this.page*PAGE_SIZE+1)+'-'+((this.page+1)*PAGE_SIZE)+' | '+this.slots.filter(Boolean).length+'/'+SLOT_COUNT+' | F7 ]',
            rows:totals.map((used,i)=>{
                const limit=CATEGORY_LIMITS[i];
                const ticks=used===0?0:used===limit?6:Math.min(5,Math.max(1,Math.round(used*6/limit)));
                return {name:CATEGORY_NAMES[i],used,limit,numerator:String(used).padStart(2,'0'),
                        denominator:String(limit),meter:'|'.repeat(ticks)+'.'.repeat(6-ticks)};
            })
        };
    }
    propose(id) {
        if (!this.slots || !Number.isInteger(id) || id<=0 || !this.owned.has(id) || !this.catalog[id]) return {ok:false,why:'not-owned'};
        const p=this.page*PAGE_SIZE, ix=this.slots.indexOf(id);
        if (ix>=0 && (ix<p || ix>=p+PAGE_SIZE)) return {ok:false,why:'other-page'};
        const k=ix>=0 ? ix : this.slots.indexOf(0,p);
        if (k<0 || k>=p+PAGE_SIZE) return {ok:false,why:'full'};
        const next=this.slots.slice(); next[k]=ix<0?id:0;
        try {this.totals(next,this.owned);} catch(e) {return {ok:false,why:e.message};}
        return {ok:true,slot:k+1,kind:ix<0?'equip':'remove',next};
    }
    toggle(id) {
        const delta=this.propose(id);
        if (!delta.ok) return delta;
        this.commit(encode(delta.next,this.plane));
        this.saved=delta.next.slice(); this.slots=delta.next;
        return {ok:true,slot:delta.slot,kind:delta.kind};
    }
    forSortie(owned) {
        if (!this.saved) return null;
        this.totals(this.saved,owned);
        return this.saved.slice();
    }
}

// The adapter is entirely display-only. Never ask the stock one-page renderer to validate a loadout.
function paintBudgetRows(view,ui){
    ui.header(view.header);
    view.rows.forEach((r,i)=>ui.row(i,r));
}
class FleetBooks {
    constructor(catalog,aircraft,read,write){
        this.catalog=catalog;this.allowed=new Set(Object.keys(aircraft).map(Number).filter(validPlane));
        this.read=read;this.write=write;this.books=new Map();
    }
    supports(id){return this.allowed.has(id);}
    matchesModel(selected,model,baseModels){
        return this.supports(selected)&&this.supports(model)&&
            (selected===model||(baseModels&&baseModels[selected]===model));
    }
    forPlane(id){
        if(!this.supports(id))throw Error('not an eligible campaign aircraft');
        if(!this.books.has(id))this.books.set(id,new SlotBook(this.catalog,t=>this.write(id,t),this.read(id),id));
        return this.books.get(id);
    }
}
if (typeof module!=='undefined') module.exports={SlotBook,FleetBooks,decode,encode,CATEGORY_LIMITS,PAGE_SIZE,PAGE_COUNT,SLOT_COUNT,paintBudgetRows};
