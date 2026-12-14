const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const path = require('node:path');
const code = fs.readFileSync(path.join(__dirname,'../src/background.js'),'utf8');
let now = 1700000000000, alarm = null, store = {}, callbacks = {};
const event = name => ({addListener: cb => callbacks[name]=cb});
const fakeDate = class extends Date { static now(){return now;} };
const messenger = {
  storage:{local:{get:async k=>k===null?{...store}:typeof k==='string'?{[k]:store[k]}:{...k,...store},set:async o=>Object.assign(store,o),remove:async k=>delete store[k]}},
  accounts:{list:async()=>[]},
  alarms:{get:async n=>n==='eml-saver-retention'?alarm:null,clear:async n=>{if(n==='eml-saver-retention')alarm=null;return true},create:async(name,info)=>{if(name==='eml-saver-retention')alarm={name,scheduledTime:info.when,periodInMinutes:info.periodInMinutes}},onAlarm:event('alarm')},
  runtime:{getManifest:()=>({version:'test'}),onStartup:event('startup'),onMessage:event('message'),sendMessage:async()=>{},openOptionsPage:async()=>{}},
  archiveFiles:{getDiagnosticRequest:async()=>''},messages:{onNewMailReceived:event('new'),onUpdated:event('updated')},compose:{onAfterSend:event('sent')},action:{onClicked:event('action')}
};
const context=vm.createContext({messenger,console,Date:fakeDate, setTimeout, clearTimeout});vm.runInContext(code,context);
const evalJS=js=>vm.runInContext(js,context);
async function fire(){const a=alarm;alarm=null;now=a.scheduledTime;await callbacks.alarm(a);}
(async()=>{
 await evalJS('schedulerQueue');assert.equal(alarm,null,'disabled: no alarm');
 const norm=evalJS('normalizeSettings');const interval=evalJS('checkIntervalMinutes');
 for(const [read,ru,unread,uu,expected] of [[5,'minutes',30,'days',5],[30,'minutes',1,'years',30],[1,'hours',30,'days',60],[1,'minutes',2,'days',1],[30,'days',1,'minutes',1]]) assert.equal(interval(norm({deleteReadEnabled:true,deleteReadValue:read,deleteReadUnit:ru,deleteUnreadEnabled:true,deleteUnreadValue:unread,deleteUnreadUnit:uu})),expected);
 assert.equal(interval(norm({deleteCheckMode:'manual'})),5);assert.equal(interval(norm({deleteCheckMode:'manual',deleteCheckMinutes:60})),60);assert.equal(interval(norm({deleteCheckMode:'manual',deleteCheckMinutes:61})),5);assert.equal(interval(norm({deleteCheckMode:'manual',deleteCheckMinutes:0})),5);
 const settings = {deleteEnabled:true,deleteReadEnabled:true,deleteReadValue:5,deleteReadUnit:'minutes',autoSaveNew:false};
 await callbacks.message({type:'save-settings',settings});assert.equal(alarm.scheduledTime,now+100);await fire();const first=now;assert.equal(alarm.scheduledTime,first+300000);
 // New mail even when automatic export is disabled, then a burst.
 now=first+5000;await callbacks.new({},{});assert.equal(alarm.scheduledTime,first+60000);now=first+10000;await callbacks.new({},{});assert.equal(alarm.scheduledTime,first+60000);
 await fire();assert.equal(now-first,60000);assert.equal(alarm.scheduledTime,now+300000);
 await callbacks.message({type:'save-settings',settings:{deleteEnabled:false}});assert.equal(alarm,null);
 await callbacks.message({type:'save-settings',settings:{deleteEnabled:true,deleteReadEnabled:false,deleteUnreadEnabled:false}});assert.equal(alarm,null);
 // Due calculation and protection.
 const due=evalJS('due'), blockReason=evalJS('messageBlockReason');const cfg=norm({deleteReadEnabled:true,deleteReadValue:5,deleteReadUnit:'minutes',deleteUnreadEnabled:false});const r={savedAt:now-600000,messageAt:now-600000,readObservedAt:now-300000};
 assert.equal(due(r,cfg,now,true),true);assert.equal(due(r,cfg,now,false),false);assert.equal(due({...r,readObservedAt:now-299999},cfg,now,true),false);const folder={id:'inbox'}, receipt={headerMessageId:'test'};
 assert.equal(blockReason({folder,headerMessageId:'test',read:true,flagged:true},folder,receipt,cfg),'starredOrUnknownFlag');
 assert.equal(blockReason({folder,headerMessageId:'test',read:true,flagged:false},folder,receipt,cfg),null);
 console.log('Scheduler, event coalescing, disabled state, normalization, retention and starred protection: passed.');
})().catch(e=>{console.error(e);process.exitCode=1;});
