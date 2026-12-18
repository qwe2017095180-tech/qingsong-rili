import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {wecomFiles, target} from '../lib/wecom.mjs';

const group='wecom:group:同名', single='wecom:single:同名';
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'qs-wecom-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const we=wecomFiles(root);
  const settings={groups:[{wxid:group},{wxid:'wxid_demo'}],lookbackHours:24};
  we.syncSettings(settings);
  const file=name=>path.join(root,'wecom',name+'.json');
  const config=()=>JSON.parse(fs.readFileSync(file('targets'),'utf8'));
  const write=chats=>fs.writeFileSync(file('messages'),JSON.stringify({revision:config().revision,chats}));
  return {we,settings,config,write,file};
}
const dt=new Date(Date.now()+8*3600000).toISOString().slice(0,19).replace('T',' ');
const chat={...target(group),messages:[dt+' 甲：明天交表',dt+' 甲：明天交表',dt+' 乙: 后天开会']};
test('WeCom only includes selected chat type + name and deduplicates timed lines',t=>{
  const {we,settings,config,write}=fixture(t);
  assert.deepEqual(config().chats,[target(group)]);
  write([chat,{...target(single),messages:[dt+' 乙：不收录']}]);
  const view=we.snapshot(settings);
  assert.deepEqual(view.read(group).messages.map(x=>x.content),['明天交表','后天开会']);
  assert.equal(view.read(group,1).messages[0].sender,'乙');
  assert.throws(()=>view.read(single));
  assert.throws(()=>we.paste(settings,single,'不收录'));
  assert.throws(()=>target('wecom:group:a\nb'));
});
test('WeCom skips ambiguous names and stale files after scope changes',t=>{
  const {we,settings,write}=fixture(t);
  write([chat,chat]);
  assert.throws(()=>we.snapshot(settings).read(group),/重名/);
  write([chat]);
  we.syncSettings({groups:[]});
  we.syncSettings(settings);
  assert.throws(()=>we.snapshot(settings).read(group),/范围/);
});
test('WeCom paste respects removal, duplicate submissions and partial writes',t=>{
  const {we,settings,file}=fixture(t);
  fs.writeFileSync(file('messages'),'{');
  assert.throws(()=>we.snapshot(settings).read(group),/格式/);
  assert.equal(we.paste(settings,group,'提交作业'),true);
  assert.equal(we.paste(settings,group,'提交作业'),false);
  assert.equal(we.snapshot(settings).read(group).messages.length,1);
  we.syncSettings({groups:[]});
  assert.deepEqual(JSON.parse(fs.readFileSync(file('pasted'))),[]);
});
