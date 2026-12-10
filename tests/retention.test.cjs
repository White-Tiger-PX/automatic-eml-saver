const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { webcrypto, createHash } = require('node:crypto');
const path = require('node:path');
const code = fs.readFileSync(process.argv[2] || path.join(__dirname, '../src/background.js'), 'utf8');
const raw = new Blob(['From: test@example.invalid\r\nMessage-ID: <test>\r\n\r\nTest']);
const hash = createHash('sha256').update('From: test@example.invalid\r\nMessage-ID: <test>\r\n\r\nTest').digest('hex');
const now = Date.now();
const inbox = {id:'inbox',accountId:'a',path:'/Inbox',specialUse:['inbox']};
const trash = {id:'trash',accountId:'a',path:'/Trash',specialUse:['trash']};
const sent = {id:'sent',accountId:'a',path:'/Sent',specialUse:['sent']};
const reply = {id:2,folder:sent,headerMessageId:'reply',author:'Demo <me@example.invalid>',read:true};
const message = {id:1,folder:inbox,headerMessageId:'test',read:true,flagged:false};
const key = 'exportReceipt:' + JSON.stringify(['a','/Inbox',hash]);
function fixture() {
  const store = {settings:{deleteEnabled:true,deleteReadEnabled:true,deleteReadValue:1,deleteReadUnit:'minutes'},[key]:{hash,folderId:'inbox',folderPath:'/Inbox',accountId:'a',headerMessageId:'test',savedAt:now-120000,readObservedAt:now-120000,messageAt:now-120000,path:'test.eml',size:raw.size}};
  const state = {mode:'copy',present:true,attempts:0,canDelete:true,verified:true,reply:false,failReferences:false};
  const event = {addListener() {}};
  const page = (id='inbox') => ({messages:id==='sent'?(state.reply?[reply]:[]):id==='inbox'&&state.present?[message]:[],id:null});
  const messenger = {
    storage:{local:{get:async k=>k===null?{...store}:typeof k==='string'?{[k]:store[k]}:{...k,...store},set:async o=>Object.assign(store,o),remove:async k=>delete store[k]}},
    accounts:{list:async()=>[{id:'a',rootFolder:{id:'root',accountId:'a',path:'/',isRoot:true,specialUse:[],subFolders:[inbox,trash,sent]}}]},
    folders:{getFolderCapabilities:async id=>({canDeleteMessages:id==='inbox'?state.canDelete:true,canAddMessages:true})},
    alarms:{get:async()=>null,create:async()=>{},clear:async()=>{},onAlarm:event},
    runtime:{getManifest:()=>({version:'test'}),onStartup:event,onMessage:event,sendMessage:async()=>{},openOptionsPage:async()=>{}},
    messages:{onUpdated:event,onNewMailReceived:event,list:async id=>page(id),get:async()=>message,getRaw:async()=>raw,move:async()=>{state.attempts++;if(state.mode==='throw')throw Error('move failed');if(state.mode==='move'||state.mode==='query-error')state.present=false;},query:async()=>{if(state.mode==='query-error')throw Error('query failed');return page();}},
    archiveFiles:{getDiagnosticRequest:async()=>'',getConversationReferences:async ids=>ids.map(id=>state.failReferences?null:id===2?['<test>']:[]),verifyFile:async()=>state.verified},compose:{onAfterSend:event},action:{onClicked:event}
  };
  const context=vm.createContext({messenger,console:{log(){},error(){},warn(){}},crypto:webcrypto,Date,setTimeout,clearTimeout});
  vm.runInContext(code,context);
  return {state,store,sweep:()=>vm.runInContext('sweepDeletion()',context),evalJS:js=>vm.runInContext(js,context)};
}
(async()=>{
  let f=fixture();let r=await f.sweep();assert.equal(r.moved,0);assert.equal(r.errors,1);assert.ok(f.store[key],'copy-only must retain receipt');assert.equal(f.state.present,true);
  f.state.mode='move';r=await f.sweep();assert.equal(r.moved,1);assert.equal(f.store[key],undefined);assert.equal(f.state.present,false);assert.equal(f.state.attempts,2);
  f=fixture();f.state.mode='throw';r=await f.sweep();assert.equal(r.errors,1);assert.ok(f.store[key]);
  f=fixture();f.state.mode='query-error';r=await f.sweep();assert.equal(r.errors,1);assert.ok(f.store[key]);
  f=fixture();f.state.canDelete=false;r=await f.sweep();assert.equal(r.blocked,1);assert.equal(f.state.attempts,0);assert.ok(f.store[key]);
  f=fixture();f.state.verified=false;r=await f.sweep();assert.equal(r.blocked,1);assert.equal(f.state.attempts,0);assert.ok(f.store[key]);
  f=fixture();f.state.reply=true;f.state.mode='move';r=await f.sweep();
  assert.equal(r.reasons.repliedThreadProtected,1);assert.equal(f.state.attempts,0);
  f.store.settings.deleteAllowRepliedThreads=true;r=await f.sweep();assert.equal(r.moved,1);
  f=fixture();f.state.failReferences=true;f.state.mode='move';r=await f.sweep();
  assert.equal(r.reasons.threadCheckUnavailable,1);assert.equal(f.state.attempts,0);
  f=fixture();delete f.store[key].readObservedAt;f.state.mode='move';r=await f.sweep();
  assert.ok(f.store[key].readObservedAt>=now);assert.equal(f.state.attempts,0);
  const observe=f.evalJS('updateReadObservation');
  assert.equal(observe({readObservedAt:now-120000},false,now,true).readObservedAt,null);
  assert.equal(observe({readObservedAt:null},true,now+1,true).readObservedAt,now+1);
  f=fixture();
  const classify=f.evalJS("outgoingClassifier([{id:'sent',accountId:'a',path:'/Sent',specialUse:['sent']}])");
  assert.equal(classify(reply,sent),true);
  const block=f.evalJS("conversationBlockReason");
  assert.equal(block(reply,sent,{deleteAllowSent:false},classify,new Set(),0),'sentProtected');
  console.log('PASS: reply protects incoming original; opt-out; lookup fails closed; read clock initialized and reset; sent protected.');
  console.log('PASS: copy-only, retry, move success, move exception, verification exception, non-deletable folder, invalid archive');
})().catch(e=>{console.error(e);process.exitCode=1;});
