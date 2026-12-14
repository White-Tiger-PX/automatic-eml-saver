const fs=require('node:fs');
const vm=require('node:vm');
const assert=require('node:assert/strict');
const path=require('node:path');
const {webcrypto,createHash}=require('node:crypto');
const code=fs.readFileSync(path.join(__dirname,'../src/background.js'),'utf8');
const clock=Date.UTC(2026,11,14,12);
const inbox={id:'inbox',accountId:'a',path:'/Inbox',specialUse:['inbox']};
const trash={id:'trash',accountId:'a',path:'/Trash',specialUse:['trash']};
const old=new Date(Date.UTC(2022,0,1));
const rawFor=m=>Buffer.from('Message-ID: <'+m.headerMessageId+'>\r\n\r\nExample message');
const hash=b=>createHash('sha256').update(b).digest('hex');
const msg=(id,read=true,folder=inbox)=>({id,read,folder,headerMessageId:'sample-'+id,date:old,author:'sender@example.invalid',subject:'Sample '+id});
function fixture(list) {
 let now=clock;
 const store={settings:{autoSaveNew:true,destinationMode:'custom',customArchiveFolder:'test-fixture',deleteEnabled:false},processedMessageHashes:[hash(rawFor(msg(1)))]};
 const saved=new Map(), listeners={}, alarms=new Map();
 const calls={moves:0, failed:new Set(), read:[],queries:0};
 const event=n=>({addListener:cb=>listeners[n]=cb});
 const makePage=()=>({messages:list,id:null});
 const messenger={
  storage:{local:{get:async k=>k===null?{...store}:typeof k==='string'?{[k]:store[k]}:{...k,...store},set:async o=>Object.assign(store,o),remove:async k=>delete store[k]}},
  accounts:{list:async()=>[{id:'a',rootFolder:{id:'root',accountId:'a',path:'/',isRoot:true,specialUse:[],subFolders:[inbox,trash]}}]},
  alarms:{get:async n=>alarms.get(n),create:async(n,x)=>alarms.set(n,x),clear:async n=>alarms.delete(n),onAlarm:event('alarm')},
  runtime:{getManifest:()=>({version:'test'}),onStartup:event('startup'),onMessage:event('message'),sendMessage:async()=>{},openOptionsPage:async()=>{}},
  messages:{onNewMailReceived:event('new'),onUpdated:event('updated'),query:async q=>{assert.deepEqual(Array.from(q.folderId),['inbox']);assert.equal(q.fromDate,undefined);calls.queries++;return makePage();},getRaw:async id=>{calls.read.push(id);if(calls.failed.has(id))throw Error('not synced');return new Blob([rawFor(list.find(m=>m.id===id))]);},move:async()=>calls.moves++},
  archiveFiles:{getDiagnosticRequest:async()=>'',writeFile:async(_root,rel,data)=>{saved.set(rel,Buffer.from(data,'base64'));return rel;},verifyFile:async(p,n,h)=>saved.has(p)&&saved.get(p).length===n&&hash(saved.get(p))===h},
  action:{onClicked:event('action')}
 };
 const fakeDate=class extends Date {static now(){return now}};
 const ctx=vm.createContext({messenger,console:{log(){},warn(){},error(){}},crypto:webcrypto,Date:fakeDate,Uint8Array,setTimeout,clearTimeout});
 vm.runInContext(code,ctx);
 const run=expr=>vm.runInContext(expr,ctx);
 return {store,saved,calls,run,alarms,listeners,advance:n=>now+=n,recover:()=>run('getSettings().then(recoverMissingInboxReceipts)'),receipts:()=>Object.entries(store).filter(([k])=>k.startsWith('exportReceipt:')).map(([,v])=>v)};
}
(async()=>{
  const f=fixture([msg(1),msg(2,false),msg(3,true,trash)]);
  await f.run('recoveryPlan');
  assert.equal(f.alarms.get('eml-saver-export-recovery').periodInMinutes,60);
  await f.listeners.alarm({name:'eml-saver-export-recovery'});
  assert.equal(f.store.lastReceiptRecoveryStatus.verified,2);
  assert.equal(f.saved.size,2);
  assert.deepEqual(f.calls.read,[1,2]);
  assert.equal(f.calls.moves,0);
  assert.equal(f.receipts()[0].readObservedAt,clock);
  assert.equal(f.receipts()[1].readObservedAt,undefined);
  assert.equal(f.receipts()[1].recovered,true);
  assert.equal(f.run('ageStart') (f.receipts()[1],{deleteAgeBasis:'message'},clock,false),clock);
  await f.recover();assert.deepEqual(f.calls.read,[1,2],'receipts must prevent repeated downloads');
  await f.listeners.message({type:'save-settings',settings:{autoSaveNew:false}});
  assert.equal(f.alarms.has('eml-saver-export-recovery'),false);
  assert.equal(await f.recover(),null);
  const retry=fixture([msg(7),msg(8)]);
  retry.calls.failed.add(7);
  const first=await retry.recover();
  assert.equal(first.unresolved,1);assert.equal(first.verified,1);
  assert.equal((await retry.recover()).attempted,0);
  retry.advance(6*3600000+1);retry.calls.failed.delete(7);
  assert.equal((await retry.recover()).verified,1);
  const batch=fixture(Array.from({length:20},(_,i)=>msg(i+20)));
  assert.equal((await batch.recover()).verified,16);
  assert.equal((await batch.recover()).verified,4);
  assert.equal(batch.calls.moves,0);
  console.log('PASS: old/synced read and unread Inbox mail with retention off; hash-only not a receipt; SHA verification; no move; no duplicates; automatic retry; batch cap.');
})().catch(err=>{console.error(err);process.exitCode=1;});
