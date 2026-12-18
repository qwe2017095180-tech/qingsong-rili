import test from 'node:test';
import assert from 'node:assert/strict';
import { pendingGroups, readReport, reconcile, readyIds } from '../lib/source-retry.mjs';

const ids = ['wx1', 'wx2', 'wecom:single:A', 'wecom:group:B'];
const groups = ids.map(wxid=>({wxid}));
const ok = {messages:[{},{}]};
const chats = [ok, {error:'offline'}, {messages:[{}],windowError:'closed'}, ok];

test('partial read remembers failures even with fallback messages', () => {
  assert.deepEqual(readReport(groups,chats), {
    missed: ids.slice(1,3), counts:{wechat:2,wecom:3}
  });
  assert.deepEqual(readReport(groups,chats,true).missed, ids.slice(0,3));
});
test('retry clears only successful attempts and never reinstates removed sources', () => {
  const before = JSON.parse(JSON.stringify(ids));
  assert.deepEqual(reconcile(groups,before,groups.slice(2),[ids[2]],true), ids.slice(0,3));
  assert.deepEqual(reconcile(groups,before,groups,[],false), ids);
  assert.deepEqual(reconcile(groups.slice(1),[],groups,ids,true), ids.slice(1));
  assert.deepEqual(reconcile(groups,before,groups,[],true), []);
});
test('closed windows and offline WeChat wait without model calls', () => {
  const snapshot = {byId:new Map([[ids[2],chats[2]],[ids[3],ok]])};
  assert.deepEqual(readyIds(groups,snapshot,true),[ids[3]]);
  const waiting = pendingGroups(groups,ids.slice(1,3));
  assert.deepEqual(readyIds(waiting,snapshot,true),[]);
  assert.deepEqual(readyIds(waiting,snapshot,false),[ids[1]]);
  snapshot.byId.set(ids[2],ok);
  assert.deepEqual(readyIds(waiting,snapshot,true),[ids[2]]);
});
