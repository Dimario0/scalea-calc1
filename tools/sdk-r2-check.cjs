'use strict';
// Actual pinned SDK transport, fake clock, original app and coordinator.
// No network: uses the memory socket in sdk-r1-check.cjs, and local SDK files.
const fs=require('node:fs'),path=require('node:path');
const sdk=process.argv[2];
if(!sdk)throw Error('Pass the local audit-r0/sdk directory. No download.');
const setup=fs.readFileSync(path.join(__dirname,'sdk-r1-check.cjs'),'utf8').split('ctx.ScaleaBackup=')[0];
const scenario=async function(){
    let clock=Date.parse('2026-12-06T10:00:00Z');
    ctx.Date=class extends Date{constructor(...args){super(...(args.length?args:[clock]));}static now(){return clock;}};
    const intervals=[];
    ctx.setInterval=(fn,ms)=>{intervals.push({fn,ms});return intervals.length;};
    const timer=()=>intervals.find(x=>x.ms===60000).fn();
    const frames=()=>gets;
    let attempts=0,quotaFailures=0,full=true;
    const files=new Map(), failures=[];
    const fail=name=>Object.assign(Error(name),{name});
    const handle={
        name:'synthetic-only',queryPermission:async()=>'granted',
        getFileHandle:async(name,options={})=>{
            if(!files.has(name)){
                if(!options.create)throw fail('NotFoundError');
                attempts++;
                if(full){quotaFailures++;throw fail('QuotaExceededError');}
                files.set(name,'');
            }
            return {name,isSameEntry:async other=>other.name===name,
                getFile:async()=>new File([files.get(name)],name),
                createWritable:async()=>{let value='';return {write:async s=>{value=s;},close:async()=>{files.set(name,value);},abort:async()=>{}};}
            };
        },
        removeEntry:async name=>{files.delete(name);}
    };
    const prior={day:'2026-12-05',at:'2026-12-05T10:00:00Z',filename:'previous',bookingCount:1};
    let record={handle,lastSuccess:prior};
    ctx.ScaleaBackup={...ctx.ScaleaBackup,createIDBStore:()=>({
        get:async()=>record,put:async value=>{
            record=value;
            if(value.lastError?.message.includes('места'))failures.push(clock);
        }
    })};
    vm.runInContext('const firebaseConfig={};\n'+fs.readFileSync(path.join(root,'app.js'),'utf8'),ctx);
    authCallback({uid:'synthetic-A'});
    await deadline(()=>quotaFailures===1 && failures.length===1,'first failure');
    await wait(80);assert.equal(frames(),1);assert.equal(quotaFailures,1);assert.equal(attempts,1);
    assert.equal(record.lastSuccess.filename,'previous');
    console.log('first failure, no events for 80 real ms: GET=1, allocation attempts=1, quota errors=1');
    clock+=59999;timer();await wait(50);
    assert.equal(frames(),1);assert.equal(attempts,1);
    console.log('T+59,999 synthetic ms: GET=1, no premature retry');
    clock+=1;timer();await deadline(()=>quotaFailures===2 && failures.length===2,'retry at elapsed minute');
    await wait(80);assert.equal(frames(),2);assert.equal(attempts,2);
    assert.equal(failures[1]-failures[0],60000);
    console.log('T+60,000 ms: exactly one retry; GET=2, quota errors=2, interval=60000 ms');
    // Genuine SDK disconnect after the cooldown; an offline due attempt is
    // recorded, then a real SDK reconnect wakes the overdue backup immediately.
    clock+=60000;db.goOffline();
    await deadline(()=>record.lastError?.code==='backup/offline','SDK offline state');
    assert.equal(frames(),2);full=false;revision='B';db.goOnline();
    await deadline(()=>record.lastSuccess.filename!=='previous' && !record.lastError,'reconnection catch-up');
    await wait(80);
    assert.equal(frames(),3);assert.equal(files.size,2);assert.equal(quotaFailures,2);
    assert.equal(record.pendingCompletion,null);assert.ok(!actions.some(a=>a==='p'||a==='m'));
    const payload=new File([files.get(record.lastSuccess.filename)],record.lastSuccess.filename);
    const receipt=new File([files.get(record.lastSuccess.proofFilename)],record.lastSuccess.proofFilename);
    assert.equal((await ctx.ScaleaBackup.prepareRecoveryFiles([payload,receipt])).bookings.length,1);
    console.log('SDK goOffline/goOnline at same synthetic time: catch-up GET=3, verified pair=2 files, 1 restored booking, no further read or write frames');
    console.log('SDK',fb.SDK_VERSION,'SHA verified; wire:',actions.join(','));
    db.goOffline();process.exit(0);
};
const run=new Function('require','__dirname','process',setup+'\nreturn ('+scenario.toString()+')();');
run(require('node:module').createRequire(path.join(__dirname,'sdk-r1-check.cjs')),__dirname,{...process,argv:[process.argv[0],'memory-r2',sdk],exit:code=>process.exit(code)})
 .catch(e=>{console.error(e);process.exit(1);});
