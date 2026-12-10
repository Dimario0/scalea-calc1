'use strict';
// Exact Firebase 10.8.1 from the independently audited local files; no network.
// The official SDK runs in a VM with only a synthetic in-memory WebSocket.
// The application's normal UI adapter runs against that SDK, fake auth and DOM.
const fs=require('node:fs'), path=require('node:path'), vm=require('node:vm');
const assert=require('node:assert/strict'), {createHash,webcrypto,randomUUID}=require('node:crypto');
const root=path.resolve(__dirname,'..'), sdk=process.argv[2];
if(!sdk) throw Error('Pass the local audit-r0/sdk directory. No download is performed.');
const expected={'app.js':'c958a21ca3bf399907c6e2d6682882c336fc8f2dafaec8069e1abed592ce8fa0','db.js':'1644c9b2fe51dc9cddc0efd08649de5a8d86b2f21b52e276b69d3a2c3f0ea349'};
const readSDK=name=>{const b=fs.readFileSync(path.join(sdk,name));assert.equal(createHash('sha256').update(b).digest('hex'),expected[name]);return b.toString('utf8');};
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const deadline=async(fn,label)=>{for(let i=0;i<300;i++){if(fn())return;await wait(5);}throw Error('Timeout: '+label);};
const D=require('../data');
const fixture={id:'sdk-demo',guest:'SYNTHETIC',price:60,checkIn:'2027-01-15',checkOut:'2027-01-16'};
let revision='A', allowGet=true, pauseListen=false, holdGet=false, finishGet=null, gets=0;
const listenQueue=[], actions=[];
const data=()=>({revision,bookings:[fixture]});
class MemorySocket{
    constructor(url){
        assert.match(url,/^ws:\/\/127\.0\.0\.1:9000\//);
        setTimeout(()=>{this.onopen({});this.frame({t:'c',d:{t:'h',d:{ts:Date.now(),v:'5',h:'127.0.0.1:9000',s:'synthetic-session'}}});},1);
    }
    frame(message){this.onmessage({data:JSON.stringify(message)});}
    send(text){
        const obj=JSON.parse(text);if(!obj||obj.t!=='d')return;
        const {r,a,b}=obj.d;actions.push(a);
        const respond=(s,d)=>this.frame({t:'d',d:{r,b:{s,d}}});
        setTimeout(()=>{
            if(a==='q'){
                const deliver=()=>{this.frame({t:'d',d:{a:'d',b:{p:b.p,d:data()}}});respond('ok',{});};
                if(pauseListen)listenQueue.push(deliver);else deliver();
            }else if(a==='g'){
                gets++;const reply=()=>allowGet?respond('ok',data()):respond('permission_denied',null);
                if(holdGet)finishGet=reply;else reply();
            }else respond('ok',{});
        },1);
    }
    close(){}
}
const sdkCtx=vm.createContext({console,WebSocket:MemorySocket,setTimeout,clearTimeout,setInterval,clearInterval,navigator:{userAgent:'Mozilla/5.0'},URL,TextEncoder,TextDecoder,atob,btoa});
sdkCtx.window=sdkCtx;sdkCtx.self=sdkCtx;
for(const name of ['app.js','db.js'])vm.runInContext(readSDK(name),sdkCtx);
const fb=sdkCtx.firebase;assert.equal(fb.SDK_VERSION,'10.8.1');
fb.initializeApp({databaseURL:'http://127.0.0.1:9000?ns=demo-r1',projectId:'demo-r1',apiKey:'synthetic'});
const db=fb.database();db.useEmulator('127.0.0.1',9000);
const ref=db.ref('scalea_app_data');
const domSource=fs.readFileSync(path.join(root,'tests/app.test.cjs'),'utf8').split('function dom(')[1].split('\nclass World')[0];
const ui=new Function('function dom('+domSource+'\nreturn dom();')();
let authCallback, backupOptions;
const ctx=vm.createContext({
    document:ui.document,innerWidth:1280,Blob,URL,TextEncoder,TextDecoder,
    crypto:{randomUUID,subtle:webcrypto.subtle},isSecureContext:true,showDirectoryPicker:async()=>({}),indexedDB:{},
    location:{href:'https://synthetic.invalid/',replace(){}},navigator:{locks:{request:async(_,cb)=>cb()}},
    confirm:()=>false,addEventListener(){},setInterval:()=>1,clearInterval(){},
    setTimeout:(fn,ms)=>setTimeout(fn,ms===20000?80:ms),clearTimeout,
    firebase:{SDK_VERSION:fb.SDK_VERSION,initializeApp(){},database:()=>db,auth:()=>({onAuthStateChanged:cb=>{authCallback=cb;}})}
});
ctx.window=ctx;
for(const f of ['data.js','income.js','backup.js'])vm.runInContext(fs.readFileSync(path.join(root,f),'utf8'),ctx);
ctx.ScaleaBackup={...ctx.ScaleaBackup,createIDBStore:()=>({}),createCoordinator:options=>{
    backupOptions=options;return{refresh:async()=>true,tick:async()=>false,dispose(){},busy:false};
}};
vm.runInContext('const firebaseConfig={};\n'+fs.readFileSync(path.join(root,'app.js'),'utf8'),ctx);
const editReady=()=>!ui.get('editBookingBtn').disabled && !ui.get('bookingFields').disabled;
const releaseListen=()=>{assert.equal(listenQueue.length,1);pauseListen=false;listenQueue.shift()();};
(async()=>{
    authCallback({uid:'synthetic-A'});
    await deadline(editReady,'initial current subscription');
    pauseListen=true;revision='B';
    const fresh=await backupOptions.readFresh();
    assert.equal(fresh.data.revision,'B');assert.equal(gets,1);assert.equal(fresh.isCurrent(),true);
    await deadline(()=>listenQueue.length===1,'renewed subscribe pending');
    assert.equal(editReady(),false);assert.match(ui.get('syncBanner').textContent,/первое значение/);
    console.log('SDK 10.8.1: detached GET returned B; renewed listener delayed: both edit/form disabled; GET frames',gets);
    releaseListen();await deadline(editReady,'renewed current value');
    let checked;
    await ref.transaction(current=>{
        checked=D.reduceOperation(current,{type:'updateBooking',id:fixture.id,expectedBooking:fixture,booking:{...fixture,guest:'SYNTHETIC NEW'}}).bookings[0].guest;
        return undefined; // dry calculation, no write frame
    },undefined,false);
    assert.equal(checked,'SYNTHETIC NEW');assert.ok(!actions.includes('p'));
    console.log('Renewed subscription delivered B: edit enabled; ordinary dry-run transaction validates; 0 writes');
    await wait(20);
    pauseListen=true;allowGet=false;
    await assert.rejects(backupOptions.readFresh(),/Кэш не сохранён/);
    await deadline(()=>listenQueue.length===1,'listener restored after denial');
    assert.equal(editReady(),false);releaseListen();await deadline(editReady,'ready after denial');
    console.log('Denied GET: no backup result, edit waits for current subscription, then recovers; GET frames',gets);
    pauseListen=true;allowGet=true;holdGet=true;
    const beforeQ=actions.filter(a=>a==='q').length;
    const timed=backupOptions.readFresh();
    await deadline(()=>finishGet!==null,'held GET');
    await assert.rejects(timed,/вовремя/);
    assert.equal(editReady(),false);assert.equal(actions.filter(a=>a==='q').length,beforeQ);
    authCallback({uid:'synthetic-B'});assert.equal(editReady(),false);
    await wait(20);assert.equal(actions.filter(a=>a==='q').length,beforeQ,'new session must wait until old get drains');
    revision='C';holdGet=false;finishGet();
    await deadline(()=>listenQueue.length===1,'new session subscribe only after drained GET');
    assert.equal(editReady(),false);
    releaseListen();await deadline(editReady,'fresh value for new session');
    assert.equal(actions.filter(a=>a==='q').length,beforeQ+1);
    assert.ok(!actions.some(a=>a==='p'||a==='m'));
    console.log('Timeout: old response drained with no listener; changed synthetic session waited; only its fresh listener enabled writing; 0 write frames');
    console.log('SDK SHA verified; isolated wire actions:',actions.join(','));
    db.goOffline();process.exit(0);
})().catch(e=>{console.error(e);db.goOffline();process.exit(1);});
