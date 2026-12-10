'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const D = require('../data');
const B = require('../backup');
const clone = value => JSON.parse(JSON.stringify(value));
const synthetic = {bookings:[
    {id:'demo-a',guest:'FAKE A',checkIn:'2027-01-01',checkOut:'2027-01-04',price:60,advancePayment:{status:'received',amountCents:2500},paymentEntries:{p:{id:'p',amountCents:5000,receivedOn:'2026-12-19'}},deletedPaymentIds:{removed:true},extra:{untouched:true}},
    {id:'demo-b',guest:'FAKE B',checkIn:'2027-01-04',checkOut:'2027-01-05',price:65,extra:['synthetic']}
],prices:[10,20],deletedBookingIds:{'demo-deleted':true},customRoot:{example:true}};
const fail = name => Object.assign(new Error('FAKE '+name),{name});
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
class DiskFolder {
    constructor(root){this.root=root;this.name='synthetic';this.permission='granted';this.request='granted';this.mode='ok';this.requests=0;this.cleanupFails=false;this.cleanupCalls=0;this.creates=0;this.afterClose=null;this.beforeWriter=null;this.afterWrite=null;this.readFails=false;this.afterCreate=null;}
    async queryPermission(){return this.permission;}
    async requestPermission(){this.requests++;this.permission=this.request;return this.permission;}
    async isSameEntry(other){return this.root===other.root;}
    async removeEntry(name){this.cleanupCalls++;if(this.cleanupFails)throw fail('NotAllowedError');await fs.unlink(path.join(this.root,name));}
    async getFileHandle(name, options={}){
        if (this.permission!=='granted') throw fail('NotAllowedError');
        const file=path.join(this.root,name);
        try {await fs.stat(file);} catch(e) {
            if(e.code!=='ENOENT') throw e;
            if(!options.create) throw fail('NotFoundError');
            await fs.writeFile(file,'',{flag:'wx'});this.creates++;this.afterCreate?.(name);
        }
        return {
            isSameEntry:async other=>other.path===file, path:file,
            getFile: async()=>{
                const size=(await fs.stat(file)).size;
                if(this.readFails)throw fail('NotReadableError');
                if(this.mode==='readback' && size>0 && name.endsWith('.pending.json')) throw fail('NotReadableError');
                return {name,size,text:()=>fs.readFile(file,'utf8'),arrayBuffer:async()=>{const buf=await fs.readFile(file);return buf.buffer.slice(buf.byteOffset,buf.byteOffset+buf.byteLength);}};
            },
            createWritable:async()=>{
                if(this.mode==='write') throw fail('QuotaExceededError');
                this.beforeWriter?.(name);
                let content='';
                return {write:async s=>{if(this.mode==='quota' || (this.mode==='markerWrite' && name.endsWith('.verified')))throw fail('QuotaExceededError');content=s;this.afterWrite?.(name);},
                    close:async()=>{
                        if(this.mode==='close') {await fs.writeFile(file,content.slice(0,80)); throw fail('NotReadableError');}
                        await fs.writeFile(file,this.mode==='corruption' || (this.mode==='markerCorruption' && name.endsWith('.verified'))?content+'CORRUPTION':content);
                        this.afterClose?.(name);
                        if(this.mode==='markerCloseError'&&name.endsWith('.verified'))throw fail('NotReadableError');
                    },
                    abort:async()=>{}};
            }
        };
    }
}
async function fixture(t) {
    const root=await fs.mkdtemp('/tmp/scaleastay-sol-synthetic-');
    t.after(()=>fs.rm(root,{recursive:true,force:true})); // created exclusively by this test
    const folder=new DiskFolder(root);
    let current=null, queue=Promise.resolve(), now=new Date(2027,0,10,12), reads=0, ready=true, epoch=0, failRead=false, failPut=false, failFinalPut=false, latest=clone(synthetic), status=null, count=0;
    const store={get:async()=>current,put:async value=>{if(failPut || (failFinalPut && current?.pendingCompletion && !value.pendingCompletion && value.lastSuccess?.filename!==current.lastSuccess?.filename))throw Error('synthetic storage failure');current={...value};}};
    const lock=cb=>{const next=queue.then(cb); queue=next.catch(()=>{});return next;};
    const makeController = () => B.createCoordinator({
        store, lock, source:'demo', now:()=>new Date(now), uuid:()=>String(++count),
        isReady:()=>ready, readFresh:async()=>{reads++;if(failRead)throw Error('synthetic server read rejected');const old=epoch;return {data:clone(latest),isCurrent:()=>ready&&old===epoch};},
        onStatus:s=>{status=s;}
    });
    return {folder,root,makeController,files:()=>fs.readdir(root),read:name=>fs.readFile(path.join(root,name),'utf8'),
        get current(){return current;},get reads(){return reads;},get status(){return status;},
        time:d=>{now=d;},ready:v=>{ready=v;epoch++;},update:v=>{latest=clone(v);},setReadError:v=>{failRead=v;},setPutError:v=>{failPut=v;},setFinalPutError:v=>{failFinalPut=v;},get state(){return{ready,epoch}}};
}
test('real filesystem: first, repeated forced and next-day catch-up create unique verified full files; fresh isolated restore and re-import', async t=>{
    const f=await fixture(t), c=f.makeController();
    assert.equal(await c.choose(f.folder),true);
    const first=f.current.lastSuccess;
    const before=await f.read(first.filename);
    assert.equal(f.reads,1); assert.equal(JSON.parse(before)._scaleaExport.verifiedSource,'demo-store-read');
    assert.ok((await f.files()).includes(first.proofFilename));
    const prepared=await B.prepareRecoveryFiles(await Promise.all([first.filename,first.proofFilename].map(async name=>{const file=await (await f.folder.getFileHandle(name)).getFile();return {...file,name};})));
    assert.equal(prepared.bookings.length,synthetic.bookings.length);
    const copy=JSON.parse(before); delete copy._scaleaExport;
    assert.deepEqual(copy,D.normalizeData(synthetic));
    assert.equal(await c.tick(),false); assert.equal(f.reads,1);
    const updated=clone(synthetic); updated.customRoot.example='new synthetic state';
    f.update(updated);
    assert.equal(await c.tick({force:true}),true); const second=f.current.lastSuccess.filename;
    assert.notEqual(first.filename,second); assert.equal(hash(await f.read(first.filename)),hash(before));
    f.time(new Date(2027,0,12,8)); assert.equal(await c.tick(),true); // missed day produces fresh copy, no fabricated backdated one
    assert.equal((await f.files()).length,6); assert.equal(f.current.lastSuccess.day,'2027-01-12');
    const final=JSON.parse(await f.read(f.current.lastSuccess.filename));
    assert.equal(final.customRoot.example,'new synthetic state');
    const bookings=D.prepareImport(final).bookings;
    const isolated=D.reduceOperation({bookings:[]},{type:'import',bookings});
    assert.deepEqual(isolated.bookings,updated.bookings);
    assert.deepEqual(D.reduceOperation(isolated,{type:'import',bookings}),isolated);
    assert.deepEqual(D.normalizeData(final).deletedBookingIds,updated.deletedBookingIds);
    t.diagnostic('SHA-256 unchanged first='+hash(before)+'; pairs=3; restored bookings='+isolated.bookings.length);
});
test('same-day simultaneous automatic events on two controllers use one lock and one verified pair; settings survive controller reload',async t=>{
    const f=await fixture(t), a=f.makeController(), b=f.makeController();
    await a.choose(f.folder); const first=f.current.lastSuccess.filename;
    f.time(new Date(2027,0,11,0,3)); const results=await Promise.all([a.tick(),b.tick(),a.tick()]);
    assert.equal(results.filter(Boolean).length,1);assert.equal((await f.files()).length,4);
    a.dispose(); const reload=f.makeController(); await reload.refresh(); assert.equal(reload.handle,f.folder);
    assert.equal(await reload.tick(),false); assert.ok((await f.files()).includes(first));
});
test('offline, denied read, lost permission and restored permission do not promote success',async t=>{
    const f=await fixture(t), c=f.makeController(); await c.choose(f.folder);
    const first=f.current.lastSuccess.filename, original=await f.read(first);
    f.time(new Date(2027,0,11,8)); f.ready(false);
    assert.equal(await c.tick(),false); assert.match(f.current.lastError.message,/подключения/);assert.equal(f.reads,1);
    assert.equal(f.current.lastSuccess.filename,first); assert.equal((await f.files()).length,2);
    f.ready(true); f.setReadError(true); assert.equal(await c.tick({retryNow:true}),false);
    assert.equal((await f.files()).length,2);
    f.setReadError(false);f.folder.permission='prompt'; assert.equal(await c.tick({force:true}),false);
    assert.match(f.current.lastError.message,/разрешения/);assert.equal(f.folder.requests,0);
    f.folder.request='denied'; assert.equal(await c.resume(),false);assert.equal(f.folder.requests,1);
    f.folder.request='granted'; assert.equal(await c.resume(),true); assert.equal(f.folder.requests,2);
    assert.equal(f.current.lastError,null); assert.equal((await f.files()).length,4);
    assert.equal(hash(await f.read(first)),hash(original));
});
test('write error, corruption and failed settings commit retain previous successful copy',async t=>{
    const f=await fixture(t), c=f.makeController();await c.choose(f.folder);
    const prior=f.current.lastSuccess, before=await f.read(prior.filename);
    f.time(new Date(2027,0,11,8));f.folder.mode='quota';assert.equal(await c.tick(),false);
    assert.match(f.current.lastError.message,/места/);assert.deepEqual(f.current.lastSuccess,prior);
    f.folder.mode='corruption';assert.equal(await c.tick({force:true}),false);
    assert.match(f.current.lastError.message,/не совпадает/);assert.deepEqual(f.current.lastSuccess,prior);
    f.folder.mode='ok';f.setPutError(true);assert.equal(await c.tick({force:true}),false);
    assert.deepEqual(f.current.lastSuccess,prior);assert.deepEqual(f.status.record.lastSuccess,prior);
    assert.equal(hash(await f.read(prior.filename)),hash(before));
});
test('backups can be disabled without deleting files and no spontaneous writes after disable',async t=>{
    const f=await fixture(t), c=f.makeController();await c.choose(f.folder);
    const first=f.current.lastSuccess;assert.equal(await c.disable(),true);assert.equal(f.current.handle,null);
    f.time(new Date(2027,0,12));assert.equal(await c.tick(),false);assert.deepEqual(f.current.lastSuccess,first);
    assert.equal((await f.files()).length,2);
});
test('collision with existing file is skipped; no overwrite',async t=>{
    const f=await fixture(t), at=new Date(2027,0,11,8), prefix='scaleastay_demo_'+at.toISOString().replace(/[:.]/g,'-')+'_';
    await fs.writeFile(path.join(f.root,prefix+'collision.json'),'KEEP');
    const ids=['collision','unique'];
    const saved=await B.saveSnapshot(f.folder,'demo',D.normalizeData(synthetic),at,()=>ids.shift(),()=>true);
    assert.equal(saved.filename,prefix+'unique.pending.json');assert.equal(await f.read(prefix+'collision.json'),'KEEP');
});
test('stale source after disconnect during read/write is rejected, nothing marked current',async t=>{
    const f=await fixture(t), now=new Date(2027,0,11,8);
    let current=true;const orig=f.folder.getFileHandle.bind(f.folder);
    f.folder.getFileHandle=async(...args)=>{
        const handle=await orig(...args);
        const create=handle.createWritable;
        handle.createWritable=async(...options)=>{const writer=await create(...options);const write=writer.write;writer.write=async s=>{await write(s);current=false;};return writer;};
        return handle;
    };
    await assert.rejects(B.saveSnapshot(f.folder,'demo',D.normalizeData(synthetic),now,()=>crypto.randomUUID(),()=>current),/Связь или сеанс/);
});
test('detached read bypasses active-cache simulation, reattaches on success and all failures',async()=>{
    let listening=true, current=true, gets=0, attached=0;
    const context={
        detach:()=>{listening=false;},attach:()=>{listening=true;attached++;},
        get:async()=>{gets++;return listening?{stale:true}:clone(synthetic);},
        isCurrent:()=>current,timeout:p=>p
    };
    assert.deepEqual(await B.detachedRead(context),synthetic);
    assert.equal(listening,true);assert.equal(attached,1);assert.equal(gets,1);
    await assert.rejects(B.detachedRead({...context,get:async()=>{throw Error('denied');}}),/Кэш не сохранён/);
    assert.equal(listening,true);assert.equal(attached,2);
    await assert.rejects(B.detachedRead({...context,get:async()=>{current=false;return synthetic;}}),/Соединение изменилось/);
    assert.equal(listening,true);assert.equal(attached,3);
    await assert.rejects(B.detachedRead(context),/Нет подтверждённой связи/);assert.equal(attached,3);
});
test('snapshot verification rejects missing/wrong metadata or changed bytes; manual export explicitly not fresh',()=>{
    const at=new Date('2027-01-01T00:00:00Z');
    const manual=B.makeExport(synthetic,at,'demo',false,false);
    assert.equal(manual._scaleaExport.verifiedSource,'visible-view');
    const text=JSON.stringify(manual);
    assert.throws(()=>B.verifySnapshot(text,text),/свежий/);
    const auto=JSON.stringify(B.makeExport(synthetic,at,'demo',true,true));
    assert.throws(()=>B.verifySnapshot(auto+' ',auto),/не совпадает/);
    assert.deepEqual(B.verifySnapshot(auto,auto).bookings,synthetic.bookings);
});

test('R1 QA-02/F2: write, close, readback and proof failures leave no ordinary final file or successful marker; failed cleanup is explicit', async t=>{
    const f=await fixture(t), c=f.makeController(); assert.equal(await c.choose(f.folder),true);
    const prior=f.current.lastSuccess, original=await f.read(prior.filename), originalProof=await f.read(prior.proofFilename);
    f.time(new Date(2027,0,11,8));
    for (const mode of ['write','close','readback','corruption','markerWrite','markerCorruption']) {
        f.folder.mode=mode;
        assert.equal(await c.tick({force:true}),false,mode);
        assert.deepEqual(f.current.lastSuccess,prior);
        assert.deepEqual((await f.files()).sort(),[prior.filename,prior.proofFilename].sort(),mode);
    }
    // Cleanup may be denied by the browser. Only an explicitly pending filename
    // remains; normal import refuses it without a verified proof and reports it.
    f.folder.mode='close'; f.folder.cleanupFails=true;
    assert.equal(await c.tick({force:true}),false);
    assert.match(f.current.lastError.message,/Не удалось очистить/);
    const leftover=(await f.files()).filter(n=>![prior.filename,prior.proofFilename].includes(n));
    assert.equal(leftover.length,1); assert.match(leftover[0],/\.pending\.json$/);
    const file=await (await f.folder.getFileHandle(leftover[0])).getFile();
    await assert.rejects(B.prepareRecoveryFiles([file]),/Без подтверждения/);
    assert.equal(await f.read(prior.filename),original); assert.equal(await f.read(prior.proofFilename),originalProof);
    assert.deepEqual(f.current.lastSuccess,prior);
    t.diagnostic('6 injected failures cleaned; denied cleanup leaves explicitly pending file; previous pair unchanged '+hash(original));
});

test('R1 QA-02: marker collides, missing/wrong marker and corrupted payload cannot be restored as verified copies', async t=>{
    const f=await fixture(t), at=new Date(2027,0,11,8), prefix='scaleastay_demo_'+at.toISOString().replace(/[:.]/g,'-')+'_';
    await fs.writeFile(path.join(f.root,prefix+'occupied.verified'),'KEEP');
    const ids=['occupied','free'];
    const saved=await B.saveSnapshot(f.folder,'demo',synthetic,at,()=>ids.shift(),()=>true);
    assert.match(saved.filename,/free\.pending\.json$/); assert.equal(await f.read(prefix+'occupied.verified'),'KEEP');
    const file=await (await f.folder.getFileHandle(saved.filename)).getFile();
    const marker=await (await f.folder.getFileHandle(saved.proofFilename)).getFile();
    assert.equal((await B.prepareRecoveryFiles([file,marker])).bookings.length,2);
    await assert.rejects(B.prepareRecoveryFiles([file]),/подтверждения/);
    await assert.rejects(B.prepareRecoveryFiles([file,{...marker,name:'different.verified'}]),/подтверждения/);
    // Fixture corruption only, no production data; no file is modified by importer.
    const damagedText=(await file.text()).replace('FAKE A','FAKE Z');
    const changed=new File([damagedText],file.name);
    await assert.rejects(B.prepareRecoveryFiles([changed,marker]),/контрольной суммой/);
    assert.equal(await f.read(saved.filename),await file.text());
});

test('R1 QA-03/F3: valid UTF-8 JSON at limit−1, limit & limit+1 through real disk and normal recovery parser',async t=>{
    const f=await fixture(t), at=new Date(2027,0,10,12), c=f.makeController();
    const makeRaw=target=>{
        const raw=clone(synthetic); raw.customRoot.padding='';
        const base=Buffer.byteLength(JSON.stringify(B.makeExport(raw,at,'demo',true,true),null,2),'utf8');
        raw.customRoot.padding='x'.repeat(target-base);
        return raw;
    };
    for (const size of [B.MAX_IMPORT_BYTES-1,B.MAX_IMPORT_BYTES]) {
        f.update(makeRaw(size));
        assert.equal(size===B.MAX_IMPORT_BYTES-1?await c.choose(f.folder):await c.tick({force:true}),true);
        const success=f.current.lastSuccess;
        assert.equal(success.bytes,size);
        const files=await Promise.all([success.filename,success.proofFilename].map(async n=>(await f.folder.getFileHandle(n)).getFile()));
        assert.equal(files[0].size,size);
        assert.deepEqual((await B.prepareRecoveryFiles(files)).bookings,synthetic.bookings);
        t.diagnostic('verified and recoverable bytes='+size+' sha256='+success.sha256);
    }
    const prior=f.current.lastSuccess, before=await f.files();
    f.update(makeRaw(B.MAX_IMPORT_BYTES+1));
    assert.equal(await c.tick({force:true}),false);
    assert.deepEqual(f.current.lastSuccess,prior); assert.match(f.current.lastError.message,/10 485 760/);
    assert.deepEqual((await f.files()).sort(),before.sort());
    t.diagnostic('rejected limit+1 without allocating files: '+(B.MAX_IMPORT_BYTES+1));
});

test('R1: selecting a different folder with an oversized export retains the previous success date and pair',async t=>{
    const f=await fixture(t),c=f.makeController();await c.choose(f.folder);
    const prior=f.current.lastSuccess,oldHash=hash(await f.read(prior.filename));
    const nextRoot=await fs.mkdtemp('/tmp/scaleastay-r1-other-');
    t.after(()=>fs.rm(nextRoot,{recursive:true,force:true}));
    const other=new DiskFolder(nextRoot);other.name='other synthetic';
    f.update({...synthetic,padding:'x'.repeat(B.MAX_IMPORT_BYTES)});
    assert.equal(await c.choose(other),false);
    assert.deepEqual(f.current.lastSuccess,prior);
    assert.match(f.current.lastError.message,/10 485 760/);
    assert.deepEqual(await fs.readdir(nextRoot),[]);
    assert.equal(hash(await f.read(prior.filename)),oldHash);
    f.update(synthetic);assert.equal(await c.tick({force:true}),true);
    assert.equal(f.current.lastSuccess.folder,'other synthetic');
    assert.equal((await fs.readdir(nextRoot)).length,2);
});

test('R1: failed cleanup of a corrupt proof leaves a visibly pending pair that normal import rejects',async t=>{
    const f=await fixture(t),c=f.makeController();await c.choose(f.folder);
    const prior=f.current.lastSuccess, before=await f.read(prior.filename), beforeProof=await f.read(prior.proofFilename);
    f.folder.mode='markerCorruption'; f.folder.cleanupFails=true;
    assert.equal(await c.tick({force:true}),false);assert.deepEqual(f.current.lastSuccess,prior);
    assert.match(f.current.lastError.message,/Не удалось очистить/);
    const leftover=(await f.files()).filter(n=>![prior.filename,prior.proofFilename].includes(n));
    assert.equal(leftover.length,2);
    assert.ok(leftover.some(n=>n.endsWith('.pending.json')));assert.ok(leftover.some(n=>n.endsWith('.verified')));
    const files=await Promise.all(leftover.map(async n=>(await f.folder.getFileHandle(n)).getFile()));
    await assert.rejects(B.prepareRecoveryFiles(files));
    assert.equal(await f.read(prior.filename),before);assert.equal(await f.read(prior.proofFilename),beforeProof);
});

async function filesFor(folder, details) {
    return Promise.all([details.filename,details.proofFilename].map(async name=>new File([await fs.readFile(path.join(folder.root,name))],name)));
}
async function checkUI(files, accepted) {
    // Normal app import handler and synthetic transaction model, separate instance.
    const file=path.join(__dirname,'app.test.cjs');
    const source=(await fs.readFile(file,'utf8')).split('function refreshDraft(')[0];
    const World=new Function('require','__dirname',source+'\nreturn World;')(require('node:module').createRequire(file),__dirname);
    const w=new World(), c=w.client('r2-isolated-restore');
    const input=c.get('fileInputMobile'); input.files=files;
    const p=c.context.uploadBackup(input);
    if (accepted) {
        for(let i=0;i<200&&!w.pending.length;i++)await new Promise(r=>setTimeout(r,2));
        assert.equal(w.pending.length,1);w.commit(c);await p;
        assert.deepEqual(w.data.bookings,synthetic.bookings);
        // The same pair in a second import cannot duplicate records.
        input.files=files;const again=c.context.uploadBackup(input);
        for(let i=0;i<200&&!w.pending.length;i++)await new Promise(r=>setTimeout(r,2));
        assert.equal(w.pending.length,1);w.commit(c);await again;
        assert.equal(w.data.bookings.length,synthetic.bookings.length);
    } else {
        await p;assert.equal(c.confirmCalls.length,0);assert.equal(c.transactions.length,0);
    }
}

test('R2-01: directory failure cooldown starts at failure, external wake cannot elide it, legitimate offline catch-up is immediate',async t=>{
    const f=await fixture(t),c=f.makeController();
    assert.equal(await c.choose(f.folder),true);
    const prior=f.current.lastSuccess, before=await f.read(prior.filename);
    const start=new Date(2027,0,11,8).getTime();
    f.time(new Date(start));
    f.folder.beforeWriter=()=>{f.time(new Date(start+45000));throw fail('QuotaExceededError');};
    assert.equal(await c.tick(),false);assert.equal(f.reads,2);
    assert.equal(Date.parse(f.current.lastError.at),start+45000);
    f.folder.beforeWriter=null;
    f.time(new Date(start+104999)); // 59,999 ms after actual failure
    assert.equal(await c.tick(),false);
    assert.equal(await c.tick({retryNow:true}),false);
    assert.equal(f.reads,2);assert.deepEqual(f.current.lastSuccess,prior);
    f.time(new Date(start+105000));
    assert.equal(await c.tick(),true);assert.equal(f.reads,3);
    assert.equal(hash(await f.read(prior.filename)),hash(before));
    f.time(new Date(2027,0,12,8));f.ready(false);
    assert.equal(await c.tick(),false);assert.equal(f.reads,3);
    assert.equal(f.current.lastError.code,'backup/offline');
    f.ready(true);assert.equal(await c.tick({retryNow:true}),true);
    assert.equal(f.reads,4);assert.equal((await f.files()).length,6);
    t.diagnostic('failure at T+45000, suppressed at failure+59999, one retry at +60000; actual offline recovery immediately succeeds');
});

test('R2-02: valid receipt at close plus disconnect and denied cleanup is a confirmed local pair, not an error',async t=>{
    const f=await fixture(t),c=f.makeController();assert.equal(await c.choose(f.folder),true);
    const prior=f.current.lastSuccess, before=await f.read(prior.filename), beforeProof=await f.read(prior.proofFilename);
    f.time(new Date(2027,0,11,8));f.folder.cleanupFails=true;
    f.folder.afterClose=name=>{if(name.endsWith('.verified'))f.ready(false);};
    assert.equal(await c.tick({force:true}),true);
    const done=f.current.lastSuccess;
    assert.notEqual(done.filename,prior.filename);assert.equal(f.current.lastError,null);
    assert.equal(f.current.pendingCompletion,null);assert.match(f.current.lastWarning,/после начала фиксации/);
    assert.equal(f.folder.cleanupCalls,0);assert.equal((await f.files()).length,4);
    const pair=await filesFor(f.folder,done);
    assert.equal((await B.prepareRecoveryFiles(pair)).bookings.length,2);
    await checkUI(pair,true);
    c.dispose();const reload=f.makeController();await reload.refresh();
    assert.equal(f.current.lastSuccess.filename,done.filename);assert.equal(f.reads,2);
    assert.equal(await f.read(prior.filename),before);assert.equal(await f.read(prior.proofFilename),beforeProof);
    t.diagnostic('AFTER commit request: result=true, verified pair portable to fresh UI, cleanup calls=0, earlier SHA='+hash(before));
});

test('R2-02: disconnect before publishing receipt plus denied cleanup is a failed incomplete snapshot in save and restore',async t=>{
    const f=await fixture(t),c=f.makeController();await c.choose(f.folder);
    const prior=f.current.lastSuccess, before=await f.read(prior.filename), beforeProof=await f.read(prior.proofFilename);
    f.time(new Date(2027,0,11,8));f.folder.cleanupFails=true;
    f.folder.beforeWriter=name=>{if(name.endsWith('.verified'))f.ready(false);};
    assert.equal(await c.tick({force:true}),false);
    assert.deepEqual(f.current.lastSuccess,prior);assert.equal(f.current.pendingCompletion,null);
    assert.match(f.current.lastError.message,/до фиксации/);assert.match(f.current.lastError.message,/Не удалось очистить/);
    const extra=(await f.files()).filter(n=>![prior.filename,prior.proofFilename].includes(n));
    assert.equal(extra.length,2);assert.equal(await f.read(extra.find(n=>n.endsWith('.verified'))),'');
    await checkUI(await Promise.all(extra.map(async n=>new File([await fs.readFile(path.join(f.root,n))],n))),false);
    assert.equal(await f.read(prior.filename),before);assert.equal(await f.read(prior.proofFilename),beforeProof);
    t.diagnostic('BEFORE commit request: result=false, receipt=0 bytes, fresh UI rejects before confirmation, earlier pair unchanged');
});

test('R2 unknown outcome on read failure after commit, restart with local IO still unavailable, later offline local verification exactly once',async t=>{
    const f=await fixture(t),c=f.makeController();await c.choose(f.folder);
    const prior=f.current.lastSuccess, before=await f.read(prior.filename);
    f.time(new Date(2027,0,11,8));f.folder.cleanupFails=true;
    f.folder.afterClose=name=>{if(name.endsWith('.verified')){f.ready(false);f.folder.readFails=true;}};
    assert.equal(await c.tick({force:true}),false);
    assert.equal(f.current.lastError.code,'backup/unknown');assert.deepEqual(f.current.lastSuccess,prior);
    const pending=f.current.pendingCompletion.details;assert.ok(pending.sha256);
    assert.equal((await f.files()).length,4);assert.equal(f.folder.cleanupCalls,0);
    c.dispose();const reload=f.makeController();
    await reload.refresh();assert.equal(f.current.lastError.code,'backup/unknown');assert.equal(f.reads,2);
    assert.equal(await reload.tick({retryNow:true}),false);assert.equal(f.reads,2);
    f.folder.readFails=false;
    assert.equal(await reload.tick({force:true}),true); // source remains offline
    assert.equal(f.current.lastSuccess.filename,pending.filename);assert.equal(f.current.lastSuccess.at,pending.at);
    assert.equal(f.current.pendingCompletion,null);assert.equal(f.current.lastError,null);
    assert.match(f.current.lastWarning,/повторным чтением/);assert.equal(f.reads,2);
    const files=await filesFor(f.folder,pending);await checkUI(files,true);
    assert.equal(await f.read(prior.filename),before);
    t.diagnostic('READ UNAVAILABLE: unknown, previous date retained; restart + local readable pair => confirmed original time, GET count unchanged');
});

test('R2 unknown outcome later reads corrupt marker: definite incomplete status, no promotion or cleanup of older pairs',async t=>{
    const f=await fixture(t),c=f.makeController();await c.choose(f.folder);
    const prior=f.current.lastSuccess, before=await f.read(prior.filename);
    f.time(new Date(2027,0,11,8));f.folder.mode='markerCorruption';
    f.folder.afterClose=name=>{if(name.endsWith('.verified'))f.folder.readFails=true;};
    assert.equal(await c.tick({force:true}),false);
    assert.equal(f.current.lastError.code,'backup/unknown');
    const pending=f.current.pendingCompletion.details;
    c.dispose();f.folder.readFails=false;
    const reload=f.makeController();await reload.refresh();
    assert.equal(f.current.lastError.code,'backup/mismatch');assert.equal(f.current.pendingCompletion,null);
    assert.deepEqual(f.current.lastSuccess,prior);assert.equal(f.reads,2);
    await checkUI(await filesFor(f.folder,pending),false);
    assert.equal(await f.read(prior.filename),before);
    assert.equal(f.folder.cleanupCalls,0);
});

test('R2: close rejects after writing valid marker, readback nevertheless confirms; journal-final-write failure also retains verified outcome',async t=>{
    const f=await fixture(t),c=f.makeController();await c.choose(f.folder);
    const prior=f.current.lastSuccess, old=await f.read(prior.filename);
    f.time(new Date(2027,0,11,8));f.folder.mode='markerCloseError';
    assert.equal(await c.tick({force:true}),true);
    assert.match(f.current.lastWarning,/несмотря на ошибку/);
    assert.equal(f.current.lastError,null);assert.equal(f.folder.cleanupCalls,0);
    const second=f.current.lastSuccess;f.folder.mode='ok';f.time(new Date(2027,0,12,8));
    f.setFinalPutError(true);
    assert.equal(await c.tick({force:true}),true);
    const third=f.status.record.lastSuccess;
    assert.notEqual(third.filename,second.filename);assert.equal(f.status.record.lastError,null);
    assert.match(f.status.record.lastWarning,/не удалось обновить журнал/);
    assert.deepEqual(f.current.lastSuccess,second);assert.equal(f.current.pendingCompletion.details.filename,third.filename);
    await checkUI(await filesFor(f.folder,third),true);
    c.dispose();f.setFinalPutError(false);f.ready(false);
    const reload=f.makeController();await reload.refresh();
    assert.equal(f.current.lastSuccess.filename,third.filename);assert.equal(f.current.pendingCompletion,null);
    assert.equal(f.reads,3);assert.equal(await f.read(prior.filename),old);
});

test('R2: during finalization a disposed original coordinator may only finish local original scoped journal; another account unchanged',async t=>{
    const a=await fixture(t),b=await fixture(t),old=a.makeController(),next=b.makeController();
    await old.choose(a.folder);await next.choose(b.folder);
    const oldPrior=a.current.lastSuccess, nextPrior=b.current.lastSuccess, nextStatus=b.status;
    a.time(new Date(2027,0,11,8));
    a.folder.afterClose=name=>{if(name.endsWith('.verified')){old.dispose();a.ready(false);}};
    assert.equal(await old.tick({force:true}),true);
    assert.notEqual(a.current.lastSuccess.filename,oldPrior.filename);
    assert.equal(a.current.lastError,null);assert.match(a.current.lastWarning,/сеанс изменились/);
    assert.equal(b.status,nextStatus);assert.deepEqual(b.current.lastSuccess,nextPrior);assert.equal(b.reads,1);
    await checkUI(await filesFor(a.folder,a.current.lastSuccess),true);
    // Before publication, retiring original scope must leave no new usable copy.
    const c=await fixture(t), retired=c.makeController();await retired.choose(c.folder);
    const cPrior=c.current.lastSuccess;c.time(new Date(2027,0,11,8));c.folder.cleanupFails=true;
    c.folder.beforeWriter=name=>{if(name.endsWith('.verified'))retired.dispose();};
    assert.equal(await retired.tick({force:true}),false);
    assert.deepEqual(c.current.lastSuccess,cPrior);assert.deepEqual(b.current.lastSuccess,nextPrior);
    const leftovers=(await c.files()).filter(n=>![cPrior.filename,cPrior.proofFilename].includes(n));
    await checkUI(await Promise.all(leftovers.map(async n=>new File([await fs.readFile(path.join(c.root,n))],n))),false);
});

test('R2: interrupted journal before publication on restart does not create false success from empty marker',async t=>{
    const f=await fixture(t),c=f.makeController();await c.choose(f.folder);
    const prior=f.current.lastSuccess;f.folder.cleanupFails=true;
    let intent;
    await assert.rejects(B.saveSnapshot(f.folder,'demo',synthetic,new Date(2027,0,11,8),()=>crypto.randomUUID(),()=>true,
        async details=>{intent=details;throw Error('synthetic interruption before publication');}));
    assert.ok(intent);assert.equal(await f.read(intent.proofFilename),'');
    // Journal persisted just before interruption, as on a restart. Only
    // known file identities would permit removal: recovery leaves them alone.
    f.current.pendingCompletion={handle:f.folder,details:intent};
    c.dispose();const reload=f.makeController();await reload.refresh();
    assert.deepEqual(f.current.lastSuccess,prior);assert.equal(f.current.lastError.code,'backup/mismatch');
    assert.equal(f.current.pendingCompletion,null);assert.equal(f.reads,1);
    await checkUI(await filesFor(f.folder,intent),false);
});

// R3 tests use only synthetic files and a test-local journal. Simulate the
// native directory method separately from the independent older disk handle.
function enableDirectoryKeys(folder) {
    folder.keys = async function* () {
        if (this.permission !== 'granted') throw fail('NotAllowedError');
        let names;
        try { names = await fs.readdir(this.root); }
        catch (e) { if (e.code === 'ENOENT') throw fail('NotFoundError'); throw e; }
        yield* names;
    };
}
async function pendingFixture(t, nativeKeys=false) {
    const f=await fixture(t), c=f.makeController();
    if (nativeKeys) enableDirectoryKeys(f.folder);
    assert.equal(await c.choose(f.folder),true);
    const prior=f.current.lastSuccess, oldNames=[prior.filename,prior.proofFilename];
    const oldHashes=await Promise.all(oldNames.map(async n=>hash(await f.read(n))));
    f.time(new Date(2027,0,11,8));
    f.folder.afterClose=name=>{if(name.endsWith('.verified')){f.ready(false);f.folder.readFails=true;}};
    assert.equal(await c.tick({force:true}),false);
    assert.equal(f.current.lastError.code,'backup/unknown');
    assert.deepEqual(f.current.lastSuccess,prior);
    const pending={...f.current.pendingCompletion.details};
    assert.deepEqual(f.current.pendingCompletion,{handle:f.folder,details:pending});
    assert.equal((await f.files()).length,4);
    f.folder.afterClose=null; f.folder.readFails=false;
    c.dispose();
    return {f,prior,pending,oldNames,oldHashes,reads:f.reads,creates:f.folder.creates};
}
function stillUnknown({f,prior,pending,reads,creates}) {
    assert.equal(f.current.lastError.code,'backup/unknown');
    assert.deepEqual(f.current.lastSuccess,prior);
    assert.deepEqual(f.current.pendingCompletion,{handle:f.folder,details:pending});
    assert.equal(f.reads,reads);
    assert.equal(f.folder.creates,creates);
    assert.equal(f.folder.cleanupCalls,0);
}
async function oldPairIntact({f,prior,oldNames,oldHashes,reads,creates}) {
    assert.deepEqual(await Promise.all(oldNames.map(async n=>hash(await f.read(n)))),oldHashes);
    assert.equal(f.reads,reads);assert.equal(f.folder.creates,creates);assert.equal(f.folder.cleanupCalls,0);
    assert.deepEqual((await B.prepareRecoveryFiles(await filesFor(f.folder,prior))).bookings,synthetic.bookings);
}
test('R3 missing parent / repeated restarts: granted permission is not proof of accessible folder; original pair is reconciled without new reads or files',async t=>{
    for (const nativeKeys of [false,true]) {
        const state=await pendingFixture(t,nativeKeys), {f,pending,reads,creates}=state;
        const before=await f.files(), newHashes=await Promise.all([pending.filename,pending.proofFilename].map(async n=>hash(await f.read(n))));
        const away=path.join(f.root,'..',path.basename(f.root)+'-temporarily-away');
        await fs.rename(f.root,away);
        try {
            for(let i=0;i<3;i++) {
                const restart=f.makeController();await restart.refresh();stillUnknown(state);
                assert.equal(await restart.tick({force:true}),false);stillUnknown(state);
                restart.dispose();
            }
        } finally { await fs.rename(away,f.root); }
        const resumed=f.makeController();await resumed.refresh();
        assert.deepEqual(f.current.lastSuccess,{...pending,warning:'Исход прежней попытки подтверждён повторным чтением обоих файлов.'});
        assert.equal(f.current.pendingCompletion,null);assert.equal(f.current.lastError,null);
        assert.deepEqual((await f.files()).sort(),before.sort());
        assert.deepEqual(await Promise.all([pending.filename,pending.proofFilename].map(async n=>hash(await f.read(n)))),newHashes);
        await checkUI(await filesFor(f.folder,pending),true);
        await oldPairIntact(state);
        assert.equal(f.reads,reads);assert.equal(f.folder.creates,creates);
        t.diagnostic('keys='+nativeKeys+'; three reopen + retry cycles retained names/SHA/time; exact initial pair confirmed; 0 extra GET or writes/deletes; prior pair SHA '+state.oldHashes.join(' '));
    }
});
test('R3 truly missing receipt in accessible directory is mismatch, never success or deletion',async t=>{
    for(const nativeKeys of [false,true]){
        const state=await pendingFixture(t,nativeKeys),{f,prior,pending}=state;
        await fs.rename(path.join(f.root,pending.proofFilename),path.join(f.root,'removed-test-receipt'));
        const restart=f.makeController();await restart.refresh();
        assert.equal(f.current.lastError.code,'backup/mismatch');assert.equal(f.current.pendingCompletion,null);
        assert.deepEqual(f.current.lastSuccess,prior);
        await checkUI([new File([await f.read(pending.filename)],pending.filename)],false);
        await oldPairIntact(state);
        t.diagnostic('keys='+nativeKeys+'; present snapshot, absent receipt => definite mismatch; old pair still restores');
    }
});
test('R3 native enumeration proves both expected files absent from available directory',async t=>{
    const state=await pendingFixture(t,true),{f,prior,pending}=state;
    for(const name of [pending.filename,pending.proofFilename])await fs.rename(path.join(f.root,name),path.join(f.root,'removed-'+name));
    const restart=f.makeController();await restart.refresh();
    assert.equal(f.current.lastError.code,'backup/mismatch');assert.equal(f.current.pendingCompletion,null);
    assert.deepEqual(f.current.lastSuccess,prior);await oldPairIntact(state);
});
test('R3 loss of permission or failed/contradictory directory enumeration after NotFound never erases pending journal',async t=>{
    const state=await pendingFixture(t,true),{f,pending}=state;
    const get=f.folder.getFileHandle.bind(f.folder), keys=f.folder.keys.bind(f.folder);
    // Simulate a lookup failing despite the receipt still existing.
    f.folder.getFileHandle=async(name,options)=>{if(name===pending.proofFilename)throw fail('NotFoundError');return get(name,options);};
    const check=async()=>{const c=f.makeController();await c.refresh();stillUnknown(state);c.dispose();};
    await check(); // directory enumeration contradicts the lookup
    f.folder.keys=async function*(){yield pending.filename;throw fail('NotFoundError');};
    await check(); // iterator started but failed before its full result
    f.folder.keys=async function*(){yield pending.filename;this.permission='prompt';};
    await check(); // permission disappeared during enumeration
    assert.equal(f.folder.permission,'prompt');
    await check(); // a further restart without permission preserves the same journal
    f.folder.request='denied';
    const denied=f.makeController();await denied.refresh();
    assert.equal(await denied.resume(),false);stillUnknown(state);denied.dispose();
    f.folder.getFileHandle=get;f.folder.keys=keys;f.folder.request='granted';
    const resumed=f.makeController();await resumed.refresh(); stillUnknown(state);
    assert.equal(await resumed.resume(),true);
    assert.equal(f.current.pendingCompletion,null);assert.equal(f.current.lastError,null);
    assert.equal(f.current.lastSuccess.at,pending.at);assert.equal(f.current.lastSuccess.sha256,pending.sha256);
    assert.equal((await f.files()).length,4);await oldPairIntact(state);
});
test('R3 handle without directory enumeration cannot prove absence when both file lookups fail',async t=>{
    const state=await pendingFixture(t),{f,pending}=state;
    for(const n of [pending.filename,pending.proofFilename])await fs.rename(path.join(f.root,n),path.join(f.root,'removed-'+n));
    const restart=f.makeController();await restart.refresh();stillUnknown(state);
    // Once listing is supported and actually succeeds the absence is definitive.
    enableDirectoryKeys(f.folder);await restart.refresh();
    assert.equal(f.current.lastError.code,'backup/mismatch');assert.equal(f.current.pendingCompletion,null);
    await oldPairIntact(state);
});

test('Owner release: verified daily snapshot with new rates restores exact bookings, year markers and cents; ordinary legacy file still merges',async t=>{
    const f=await fixture(t), now=f.makeController();
    const extended=clone(synthetic);
    extended.tariffsByYear={'2028':{version:1,m01:9000},'2029':{version:1}};
    f.update(extended);assert.equal(await now.choose(f.folder),true);
    const snap=f.current.lastSuccess;
    const files=await Promise.all([snap.filename,snap.proofFilename].map(async name=>await (await f.folder.getFileHandle(name)).getFile()));
    const prepared=await B.prepareRecoveryFiles(files);
    const restored=D.reduceOperation({bookings:[]},{type:'import',...prepared});
    assert.deepEqual(restored.bookings,extended.bookings);assert.deepEqual(restored.tariffsByYear,extended.tariffsByYear);
    assert.equal(D.quoteStay('2027-12-31','2028-01-03',restored).totalCents,24000);
    const original=JSON.stringify(synthetic);
    const legacy=await B.prepareRecoveryFiles([{name:'legacy.json',size:Buffer.byteLength(original),text:async()=>original}]);
    assert.deepEqual(legacy,{bookings:synthetic.bookings});
    assert.deepEqual(D.reduceOperation(restored,{type:'import',...legacy}),restored);
    const reexport=B.makeExport(restored,new Date('2027-01-10T12:00:00Z'),'demo',false,true);
    const reimport=D.prepareImport(JSON.parse(JSON.stringify(reexport)));
    assert.deepEqual(D.reduceOperation({bookings:[]},{type:'import',...reimport}),restored);
    const file=path.join(__dirname,'app.test.cjs');
    const harness=(await fs.readFile(file,'utf8')).split('function refreshDraft(')[0];
    const World=new Function('require','__dirname',harness+'\nreturn World;')(require('node:module').createRequire(file),__dirname);
    const w=new World(),c=w.client('restore-verified-r4'),input=c.get('fileInputMobile');
    c.get('restoreTariffs').checked=true;input.files=await filesFor(f.folder,snap);
    const importing=c.context.uploadBackup(input);
    for(let i=0;i<200&&!w.pending.length;i++)await new Promise(r=>setTimeout(r,2));
    assert.equal(w.pending.length,1);w.commit(c);await importing;
    assert.deepEqual(w.data,restored);assert.equal(c.get('restoreTariffs').checked,false);
    t.diagnostic('verified pair bytes='+snap.bytes+'; tariffs='+JSON.stringify(restored.tariffsByYear)+'; bookings='+restored.bookings.length);
});
