import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('v2.1 relay accepts legacy v2, isolates missing IDs, orders changes and persists once', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-relay-edit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.QINGSONG_DATA_DIR = dir;
  process.env.QS_BRIDGE = '0';
  const { initBridge, syncRequest, publicNotice, PROTOCOL } = await import('../lib/bridge.mjs');
  const { store } = await import('../lib/store.mjs');
  assert.equal(PROTOCOL, 2);
  let changed = 0;
  await initBridge({ onNoticesUpdated: () => changed++ });
  const save = t.mock.method(store, 'saveNotices');
  const item = { clientId: 'a', date: '2026-12-20', title: '通知' };
  const initial = syncRequest({ createItems: [item, { ...item, clientId: 'b' }] });
  const { a, b } = initial.createdMap;
  assert.ok(a && b);
  assert.equal(changed, 1);
  for (const key of ['createItems', 'updateItems', 'deleteIds', 'statusChanges']) {
    for (const invalid of [{}, null, Array(51).fill('x')]) {
      assert.equal(syncRequest({ [key]: invalid }).ok, false);
    }
  }
  assert.equal(syncRequest({ updateItems: [{ id: a, title: '不能写入' }], deleteIds: [null] }).ok, false);
  assert.equal(syncRequest({}).notices.find(n => n.id === a).title, item.title);
  const result = syncRequest({
    createItems: [{ ...item, clientId: 'c' }],
    updateItems: [{ id: 'missing', title: '已删' }, { id: a, title: '  已编辑  ', deadline: '', note: '新备注', status: 'done' },
      { id: b, title: '待删' }, { id: a, title: '无效更新', category: '无效' }],
    statusChanges: [{ id: 'missing', status: 'skip' }, { id: a, status: 'todo' }, { id: b, status: 'skip' }],
    deleteIds: [b, 'missing'],
  });
  assert.ok(result.ok && result.createdMap.c);
  assert.deepEqual(result.updatedIds, [a, b]);
  assert.deepEqual(result.deletedIds, [b, 'missing']);
  assert.equal(result.errors.filter(e => e.id === 'missing').length, 2);
  assert.equal(result.errors.length, 3);
  assert.equal(result.notices.length, 2);
  assert.equal(changed, 2);
  assert.equal(save.mock.callCount(), 2);
  assert.deepEqual(save.mock.calls[1].arguments, [{ silent: true }]);
  store.reloadNotices();
  assert.deepEqual(result.notices, store.notices.map(publicNotice));
  assert.ok(!store.findNotice(b));
  const n = store.findNotice(a);
  assert.equal(n.title, '已编辑');
  assert.equal(n.deadline, null);
  assert.equal(n.status, 'todo');
  assert.equal(n.archivedAt, undefined);
  assert.equal(n.summary, '新备注');
  assert.deepEqual(syncRequest({ deleteIds: [b] }).deletedIds, [b]);
  assert.equal(changed, 2);
});

test('relaySnapshotNotices keeps all active notices and caps archived notices to recent 20', async () => {
  const { relaySnapshotNotices } = await import('../lib/bridge.mjs');
  const active = Array.from({ length: 25 }, (_, i) => ({
    id: `act-${i}`, title: `待办 ${i}`, status: i % 2 ? 'todo' : 'new', detail: 'x'.repeat(200), createdAt: 1000 + i,
  }));
  const archived = Array.from({ length: 35 }, (_, i) => ({
    id: `arc-${i}`, title: `归档 ${i}`, status: i % 3 ? 'done' : 'skip', detail: 'y'.repeat(200),
    createdAt: 1000 + i, archivedAt: 2000 + i,
  }));
  const snap = relaySnapshotNotices([...active, ...archived]);
  assert.equal(snap.filter(n => n.status === 'todo' || n.status === 'new').length, 25);
  const keptArchived = snap.filter(n => n.status === 'done' || n.status === 'skip');
  assert.equal(keptArchived.length, 20);
  assert.ok(keptArchived.some(n => n.id === 'arc-34'));
  assert.ok(!keptArchived.some(n => n.id === 'arc-0'));
  assert.equal(snap.find(n => n.id === 'act-0').detail.length, 200);
  assert.equal(snap.find(n => n.id === 'arc-34').detail.length, 120);
});
