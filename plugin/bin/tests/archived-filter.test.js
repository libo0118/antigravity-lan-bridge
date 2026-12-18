'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseAnnotationPbtxt, readLocalAnnotationsMap } = require('../agy-bridge');
const { createTimelineV2 } = require('../timeline-v2');

test('parseAnnotationPbtxt 与 readLocalAnnotationsMap 正确解析 archived 与 pinned 标记', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ann-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(
    parseAnnotationPbtxt('title:"[6a5555]" archived:true pinned:false'),
    { archived: true, pinned: false }
  );
  assert.deepEqual(
    parseAnnotationPbtxt('title:"Master" pinned:true'),
    { archived: false, pinned: true }
  );

  fs.writeFileSync(path.join(dir, 'cid-arch.pbtxt'), 'title:"old" archived:true\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'cid-pin.pbtxt'), 'title:"pin" pinned:true\n', 'utf8');
  const map = readLocalAnnotationsMap(dir);
  assert.deepEqual(map.get('cid-arch'), { archived: true, pinned: false });
  assert.deepEqual(map.get('cid-pin'), { archived: false, pinned: true });
});

test('listThreadsV2 默认过滤已归档会话，仅在 includeArchived=true 时返回', async () => {
  const rows = [
    { id: 'c-active', title: 'Active', isSub: false, isSideQuestion: false, archived: false, pinned: false, updatedAt: '2026-12-18T06:00:00Z' },
    { id: 'c-pinned', title: 'Pinned', isSub: false, isSideQuestion: false, archived: false, pinned: true, updatedAt: '2026-12-18T05:00:00Z' },
    { id: 'c-arch', title: 'Archived', isSub: false, isSideQuestion: false, archived: true, pinned: false, updatedAt: '2026-12-18T06:10:00Z' },
    { id: 'c-arch-pin', title: 'ArchivedPinned', isSub: false, isSideQuestion: false, archived: true, pinned: true, updatedAt: '2026-12-18T06:12:00Z' },
  ];
  const engine = createTimelineV2({
    sessionIndex: async () => rows,
    readProjects: () => [],
    goneHas: () => false,
  });

  const def = await engine.listThreadsV2({}, { limit: 50 });
  assert.deepEqual(def.threads.map(x => x.id), ['c-active', 'c-pinned']);

  const withArch = await engine.listThreadsV2({}, { limit: 50, includeArchived: true });
  assert.deepEqual(withArch.threads.map(x => x.id), ['c-arch-pin', 'c-arch', 'c-active', 'c-pinned']);
  assert.equal(withArch.threads[0].archived, true);
});
