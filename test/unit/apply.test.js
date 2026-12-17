import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../../src/engine/apply.js';
import { gitBlobId } from '../../src/hash.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';
import { IhadropError } from '../../src/errors.js';
import { renderResult } from '../../src/cli/render.js';
import { createT } from '../../src/i18n/index.js';

const ALGO = 'sha1';
const ROOT = '/var/www/example';
const TMP_RE = /\.ihadrop-tmp-[0-9a-f]{16}$/;

function item({ path, server, target, mode = 0o644 }) {
  const targetBuf = target === undefined || target === null ? null : Buffer.from(target);
  const serverBuf = server === undefined || server === null ? null : Buffer.from(server);
  return {
    path,
    repoPath: path,
    remotePath: `${ROOT}/${path}`,
    before: null,
    target: targetBuf === null ? null : gitBlobId(targetBuf, ALGO),
    loadBefore: null,
    loadTarget: targetBuf === null ? null : async () => targetBuf,
    server: serverBuf === null ? null : { oid: gitBlobId(serverBuf, ALGO), content: serverBuf, mode },
    category: serverBuf === null ? 'new' : 'upload',
  };
}

const write = (it) => ({ item: it, op: 'write', decision: 'auto' });
const del = (it) => ({ item: it, op: 'delete', decision: 'auto' });

function fakeBackup() {
  const saved = [];
  return {
    saved,
    async saveOriginal(rel, buf) {
      saved.push([rel, Buffer.from(buf)]);
      return `originals/${rel}.refreshed`;
    },
  };
}

function run(actions, {
  transport, ui = createScriptedUi(), backup = fakeBackup(), signal = new AbortController().signal, backupFiles, concurrency,
} = {}) {
  return apply({ actions, transport, backup, ui, algo: ALGO, signal, backupFiles, concurrency });
}

// Tests of where a run stops ("a done, b untouched") use one file at a time;
// the parallel case has its own tests at the end of this file.
const ONE_AT_A_TIME = { concurrency: 1 };

test('writes via temp file and rename, preserving existing mode', async () => {
  const it = item({ path: 'a.txt', server: 'old', target: 'new', mode: 0o640 });
  const transport = createMemoryTransport({ files: { [`${ROOT}/a.txt`]: 'old' }, modes: { [`${ROOT}/a.txt`]: 0o640 } });
  const ui = createScriptedUi();
  const res = await run([write(it)], { transport, ui, backupFiles: new Map([['a.txt', 'originals/a.txt']]) });

  assert.equal(res.aborted, false);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.leftovers, []);
  const writeOp = transport.ops.find((o) => o.startsWith('write '));
  const tmp = writeOp.split(' ')[1];
  assert.match(tmp, TMP_RE);
  assert.ok(tmp.startsWith(`${ROOT}/.a.txt.ihadrop-tmp-`));
  assert.deepEqual(transport.ops.slice(-3), [`write ${tmp}`, `chmod ${tmp} 640`, `rename ${tmp} -> ${ROOT}/a.txt`]);
  assert.equal(transport.files.get(`${ROOT}/a.txt`).toString(), 'new');
  assert.equal((await transport.stat(`${ROOT}/a.txt`)).mode, 0o640);
  assert.equal(res.applied.length, 1);
  assert.equal(res.applied[0].backupFile, 'originals/a.txt');
  assert.equal(res.applied[0].op, 'write');
  assert.deepEqual(
    ui.calls.filter(([n]) => n === 'progress').map(([, a]) => a),
    [{ type: 'write', path: 'a.txt', index: 1, total: 1 }],
  );
});

test('progress events are numbered in the order they are shown, also with parallel uploads', async () => {
  const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'];
  const transport = createMemoryTransport({ dirs: [ROOT] });
  const ui = createScriptedUi();
  await run(names.map((path) => write(item({ path, target: path }))), { transport, ui, concurrency: 4 });
  assert.deepEqual(
    ui.calls.filter(([n]) => n === 'progress').map(([, a]) => [a.index, a.total]),
    [[1, 5], [2, 5], [3, 5], [4, 5], [5, 5]],
  );
});

test('new file in missing directory creates directory, no chmod', async () => {
  const it = item({ path: 'sub/deep/n.txt', server: null, target: 'x' });
  const transport = createMemoryTransport({ dirs: [ROOT] });
  const res = await run([write(it)], { transport });

  assert.deepEqual(res.errors, []);
  assert.equal(transport.files.get(`${ROOT}/sub/deep/n.txt`).toString(), 'x');
  assert.ok(transport.ops.includes(`mkdirp ${ROOT}/sub/deep`));
  assert.ok(!transport.ops.some((o) => o.startsWith('chmod')));
  assert.equal(res.applied[0].backupFile, null);
  assert.deepEqual([...transport.files.keys()], [`${ROOT}/sub/deep/n.txt`]);
});

test('falls back to remove+rename when rename cannot overwrite', async () => {
  const it = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({ files: { [`${ROOT}/a.txt`]: 'old' }, failRename: true });
  const res = await run([write(it)], { transport });

  assert.deepEqual(res.errors, []);
  assert.equal(transport.files.get(`${ROOT}/a.txt`).toString(), 'new');
  assert.ok(transport.ops.includes(`remove ${ROOT}/a.txt`));
  assert.deepEqual([...transport.files.keys()], [`${ROOT}/a.txt`]);
  assert.equal(res.applied.length, 1);
});

test('cannotOverwrite but the target is gone at lstat: no remove fallback, per-file error, tmp cleaned', async () => {
  const it = item({ path: 'a.txt', server: null, target: 'new' });
  const base = createMemoryTransport({ dirs: [ROOT] });
  const transport = {
    ...base,
    async rename() {
      // the transport claims "cannot overwrite", but nothing is at the target
      throw Object.assign(new Error('EEXIST: claimed'), { code: 'EEXIST', cannotOverwrite: true });
    },
  };
  const res = await run([write(it)], { transport });

  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].path, 'a.txt');
  assert.equal(res.errors[0].code, 'EEXIST');
  assert.ok(!base.ops.some((o) => o.startsWith('remove') && !TMP_RE.test(o)));
  assert.deepEqual(res.leftovers, []);
  assert.deepEqual([...base.files.keys()], []);
  assert.deepEqual(res.applied, []);
});

test('cannotOverwrite with a non-regular target at lstat (dir or symlink): never removed', async () => {
  for (const setup of [{ dirs: [`${ROOT}/a.txt`] }, { symlinks: { [`${ROOT}/a.txt`]: '/srv/x' }, files: { '/srv/x': 'x' } }]) {
    const it = item({ path: 'a.txt', server: null, target: 'new' });
    const base = createMemoryTransport({ dirs: [ROOT], ...setup });
    let seen = 0;
    const removed = [];
    const transport = {
      ...base,
      async remove(p) {
        removed.push(p);
        return base.remove(p);
      },
      // both rechecks (round 4 m7: also right before the rename) see nothing;
      // the non-file appears between the second recheck and the rename
      async lstat(p) {
        if (p === `${ROOT}/a.txt` && seen < 2) {
          seen += 1;
          return null;
        }
        return base.lstat(p);
      },
      async rename() {
        throw Object.assign(new Error('Failure'), { code: 'EEXIST', cannotOverwrite: true });
      },
    };
    const res = await run([write(it)], { transport });
    assert.equal(res.errors.length, 1, JSON.stringify(setup));
    assert.equal(res.errors[0].code, 'EEXIST'); // the rename error itself, no fallback attempted
    assert.ok(!removed.includes(`${ROOT}/a.txt`), JSON.stringify(removed));
    assert.deepEqual(res.leftovers, []);
  }
});

test('server changed since check asks ui; skip leaves file untouched', async () => {
  const it = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({ files: { [`${ROOT}/a.txt`]: 'someone else' } });
  const ui = createScriptedUi({ concurrent: { 'a.txt': 'skip' } });
  const action = write(it);
  const res = await run([action], { transport, ui });

  assert.deepEqual(transport.ops, []);
  assert.equal(transport.files.get(`${ROOT}/a.txt`).toString(), 'someone else');
  assert.deepEqual(res.skipped, [action]);
  assert.deepEqual(res.applied, []);
  assert.equal(res.aborted, false);
  assert.equal(ui.calls.filter(([n]) => n === 'resolveConcurrentChange').length, 1);
});

test('concurrent change answered abort stops the run', async () => {
  const a = item({ path: 'a.txt', server: 'old', target: 'new' });
  const b = item({ path: 'b.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'changed', [`${ROOT}/b.txt`]: 'old' },
  });
  const res = await run([write(a), write(b)], { transport });

  assert.equal(res.aborted, true);
  assert.deepEqual(transport.ops, []);
  assert.deepEqual(res.applied, []);
});

test('unchanged file is not reported to ui', async () => {
  const it = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({ files: { [`${ROOT}/a.txt`]: 'old' } });
  const ui = createScriptedUi();
  await run([write(it)], { transport, ui });
  assert.equal(ui.calls.filter(([n]) => n === 'resolveConcurrentChange').length, 0);
});

test('concurrent overwrite refreshes backup with current server content and uses current mode', async () => {
  const it = item({ path: 'a.txt', server: 'old', target: 'new', mode: 0o644 });
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'edited meanwhile' },
    modes: { [`${ROOT}/a.txt`]: 0o600 },
  });
  const ui = createScriptedUi({ concurrent: { 'a.txt': 'overwrite' } });
  const backup = fakeBackup();
  const res = await run([write(it)], {
    transport, ui, backup, backupFiles: new Map([['a.txt', 'originals/a.txt']]),
  });

  assert.deepEqual(res.errors, []);
  assert.equal(backup.saved.length, 1);
  assert.equal(backup.saved[0][0], 'a.txt');
  assert.equal(backup.saved[0][1].toString(), 'edited meanwhile');
  assert.equal(res.applied[0].backupFile, 'originals/a.txt.refreshed');
  assert.equal((await transport.stat(`${ROOT}/a.txt`)).mode, 0o600);
  assert.equal(transport.files.get(`${ROOT}/a.txt`).toString(), 'new');
});

test('concurrent overwrite on a now-missing path: no backup, backupFile null, no chmod', async () => {
  const it = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({ dirs: [ROOT] });
  const ui = createScriptedUi({ concurrent: { 'a.txt': 'overwrite' } });
  const backup = fakeBackup();
  const res = await run([write(it)], {
    transport, ui, backup, backupFiles: new Map([['a.txt', 'originals/a.txt']]),
  });

  assert.deepEqual(res.errors, []);
  assert.equal(backup.saved.length, 0);
  assert.equal(res.applied[0].backupFile, null);
  assert.ok(!transport.ops.some((o) => o.startsWith('chmod')));
  assert.equal(transport.files.get(`${ROOT}/a.txt`).toString(), 'new');
});

test('a directory at the path is an error not-a-file: no ui question, no mutation', async () => {
  const it = item({ path: 'a.txt', server: null, target: 'new' });
  const transport = createMemoryTransport({ dirs: [`${ROOT}/a.txt`] });
  const ui = createScriptedUi({ concurrent: { 'a.txt': 'overwrite' } });
  const res = await run([write(it)], { transport, ui, backupFiles: new Map([['a.txt', 'originals/a.txt']]) });

  assert.equal(ui.calls.filter(([n]) => n === 'resolveConcurrentChange').length, 0);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'not-a-file');
  assert.equal(res.errors[0].backupFile, 'originals/a.txt');
  assert.deepEqual(transport.ops, []);
  assert.deepEqual(res.applied, []);
});

test('delete action with a directory now at the path: no remove, error not-a-file', async () => {
  const it = item({ path: 'gone.txt', server: 'old', target: null });
  const transport = createMemoryTransport({ dirs: [`${ROOT}/gone.txt`] });
  const ui = createScriptedUi({ concurrent: { 'gone.txt': 'overwrite' } });
  const res = await run([del(it)], { transport, ui });

  assert.equal(ui.calls.filter(([n]) => n === 'resolveConcurrentChange').length, 0);
  assert.equal(res.errors[0].code, 'not-a-file');
  assert.ok(!transport.ops.some((o) => o.startsWith('remove')));
  assert.deepEqual(res.applied, []);
});

test('errors carry the latest backupFile (from map)', async () => {
  const a = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'old' },
    hooks: { afterWrite: () => { throw Object.assign(new Error('x'), { code: 'EIO' }); } },
  });
  const res = await run([write(a)], { transport, backupFiles: new Map([['a.txt', 'originals/a.txt']]) });
  assert.equal(res.errors[0].backupFile, 'originals/a.txt');
});

test('errors carry the refreshed backupFile when the action fails after a refresh', async () => {
  const a = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'edited' },
    hooks: { afterWrite: () => { throw Object.assign(new Error('x'), { code: 'EIO' }); } },
  });
  const ui = createScriptedUi({ concurrent: { 'a.txt': 'overwrite' } });
  const res = await run([write(a)], { transport, ui, backupFiles: new Map([['a.txt', 'originals/a.txt']]) });
  assert.equal(res.errors[0].backupFile, 'originals/a.txt.refreshed');
});

test('refresh backup and progress happen before the mutation', async () => {
  const events = [];
  const a = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'edited' },
    hooks: { beforeWrite: () => events.push('mutation') },
  });
  const ui = {
    ...createScriptedUi({ concurrent: { 'a.txt': 'overwrite' } }),
    async progress() { events.push('progress'); },
  };
  const backup = { async saveOriginal() { events.push('backup'); return 'originals/x'; } };
  await run([write(a)], { transport, ui, backup });
  assert.deepEqual(events, ['backup', 'progress', 'mutation']);
});

test('abort raised during resolveConcurrentChange stops before mutating', async () => {
  const controller = new AbortController();
  const a = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({ files: { [`${ROOT}/a.txt`]: 'edited' } });
  const ui = {
    ...createScriptedUi(),
    async resolveConcurrentChange() { controller.abort(); return 'overwrite'; },
  };
  const res = await run([write(a)], { transport, ui, signal: controller.signal });
  assert.equal(res.aborted, true);
  assert.deepEqual(transport.ops, []);
  assert.deepEqual(res.applied, []);
});

function failingSecondRename({ failDirectWrite }) {
  const base = createMemoryTransport({ files: { [`${ROOT}/a.txt`]: 'old' }, failRename: true });
  let renames = 0;
  const transport = {
    ...base,
    async rename(f, t) {
      renames += 1;
      if (renames >= 2) throw Object.assign(new Error('rename broke'), { code: 'EIO' });
      return base.rename(f, t);
    },
    async write(p, buf) {
      if (failDirectWrite && p === `${ROOT}/a.txt`) throw Object.assign(new Error('write broke'), { code: 'ENOSPC' });
      return base.write(p, buf);
    },
  };
  return { base, transport };
}

test('second rename fails after fallback remove: direct write recovers, counts as applied, tmp deleted', async () => {
  const it = item({ path: 'a.txt', server: 'old', target: 'new', mode: 0o640 });
  const { base, transport } = failingSecondRename({ failDirectWrite: false });
  const res = await run([write(it)], { transport });

  assert.deepEqual(res.errors, []);
  assert.equal(res.applied.length, 1);
  assert.equal(base.files.get(`${ROOT}/a.txt`).toString(), 'new');
  assert.deepEqual([...base.files.keys()], [`${ROOT}/a.txt`]);
  assert.deepEqual(res.leftovers, []);
  assert.ok(base.ops.some((o) => o.startsWith(`chmod ${ROOT}/a.txt `)));
});

test('second rename and direct write both fail: tmp kept, leftovers, code target-removed', async () => {
  const it = item({ path: 'a.txt', server: 'old', target: 'new' });
  const { base, transport } = failingSecondRename({ failDirectWrite: true });
  const res = await run([write(it)], { transport, backupFiles: new Map([['a.txt', 'originals/a.txt']]) });

  assert.equal(res.applied.length, 0);
  assert.equal(res.errors.length, 1);
  const e = res.errors[0];
  assert.equal(e.code, 'target-removed');
  assert.equal(e.path, 'a.txt');
  assert.equal(e.backupFile, 'originals/a.txt');
  assert.match(e.tmp, TMP_RE);
  assert.deepEqual(res.leftovers, [e.tmp]);
  assert.equal(base.files.get(e.tmp).toString(), 'new');
});

test('stat error is a per-file error, not "missing"; next file still processed', async () => {
  const a = item({ path: 'a.txt', server: null, target: 'A' });
  const b = item({ path: 'b.txt', server: null, target: 'B' });
  const transport = createMemoryTransport({ dirs: [ROOT], statErrors: { [`${ROOT}/a.txt`]: 'EIO' } });
  const res = await run([write(a), write(b)], { transport });

  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].path, 'a.txt');
  assert.equal(res.errors[0].code, 'EIO');
  assert.ok(!transport.files.has(`${ROOT}/a.txt`));
  assert.equal(transport.files.get(`${ROOT}/b.txt`).toString(), 'B');
  assert.deepEqual(res.applied.map((x) => x.item.path), ['b.txt']);
});

test('read error during recheck is a per-file error', async () => {
  const a = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({ files: { [`${ROOT}/a.txt`]: 'old' }, readErrors: { [`${ROOT}/a.txt`]: 'EIO' } });
  const res = await run([write(a)], { transport });

  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'EIO');
  assert.deepEqual(transport.ops, []);
});

test('Ctrl+C during an upload: earlier files stay done, the file being uploaded is not put in place', async () => {
  const controller = new AbortController();
  const a = item({ path: 'a.txt', server: null, target: 'A' });
  const b = item({ path: 'b.txt', server: null, target: 'B' });
  const c = item({ path: 'c.txt', server: null, target: 'C' });
  const transport = createMemoryTransport({
    dirs: [ROOT],
    hooks: { afterWrite: (p) => (p.includes('.b.txt.') ? controller.abort() : undefined) },
  });
  const res = await run([write(a), write(b), write(c)], { transport, signal: controller.signal, ...ONE_AT_A_TIME });

  assert.equal(res.aborted, true);
  assert.deepEqual(res.applied.map((x) => x.item.path), ['a.txt']);
  assert.deepEqual(res.notAttempted, ['b.txt', 'c.txt']);
  assert.equal(transport.files.get(`${ROOT}/a.txt`).toString(), 'A');
  assert.deepEqual([...transport.files.keys()], [`${ROOT}/a.txt`]); // no b.txt, no temp file
  assert.deepEqual(res.leftovers, []);
});

test('a stop during the upload: the target is not read again before the temp file is removed', async () => {
  const controller = new AbortController();
  const b = item({ path: 'b.txt', server: 'old', target: 'B' });
  const transport = createMemoryTransport({
    files: { [`${ROOT}/b.txt`]: 'old' },
    hooks: { afterWrite: () => controller.abort() },
  });
  const reads = [];
  const read = transport.read.bind(transport);
  transport.read = async (p) => {
    reads.push([p, controller.signal.aborted]);
    return read(p);
  };
  const res = await run([write(b)], { transport, signal: controller.signal });
  assert.deepEqual(res.notAttempted, ['b.txt']);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(reads.filter(([, after]) => after), [], 'no full read of the target after the stop');
  assert.equal(transport.files.get(`${ROOT}/b.txt`).toString(), 'old');
  assert.ok(![...transport.files.keys()].some((k) => TMP_RE.test(k)));
});

test('a real git read failure is an error also when another file stopped the run (only Ctrl+C hides it)', async () => {
  let aDone;
  const aRecorded = new Promise((resolve) => {
    aDone = resolve;
  });
  const a = item({ path: 'a.txt', server: null, target: 'A' });
  const b = item({ path: 'b.txt', server: null, target: 'B' });
  b.loadTarget = async () => {
    await aRecorded;
    await new Promise((resolve) => setTimeout(resolve, 10)); // after the link-down stop is set
    throw new Error('bad object');
  };
  const transport = createMemoryTransport({
    dirs: [ROOT],
    hooks: {
      afterWrite: (p) => {
        if (p.includes('.a.txt.')) throw Object.assign(new Error('gone'), { code: 'ECONNRESET', linkDown: true });
      },
    },
  });
  const res = await apply({
    actions: [write(a), write(b)], transport, backup: fakeBackup(), ui: createScriptedUi(), algo: ALGO,
    signal: new AbortController().signal, concurrency: 2,
    onActionDone: async ({ path: p }) => {
      if (p === 'a.txt') aDone();
    },
  });
  assert.equal(res.linkDown, true);
  assert.deepEqual(res.errors.map((e) => [e.path, e.detail]), [['a.txt', 'gone'], ['b.txt', 'bad object']]);
  assert.deepEqual(res.notAttempted, []);
});

test('already aborted signal does nothing', async () => {
  const controller = new AbortController();
  controller.abort();
  const a = item({ path: 'a.txt', server: null, target: 'A' });
  const transport = createMemoryTransport({ dirs: [ROOT] });
  const res = await run([write(a)], { transport, signal: controller.signal });
  assert.equal(res.aborted, true);
  assert.deepEqual(transport.ops, []);
});

test('failed write removes temp file and records error', async () => {
  const a = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'old' },
    hooks: {
      afterWrite: () => {
        throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
      },
    },
  });
  const res = await run([write(a)], { transport });

  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'ECONNRESET');
  assert.deepEqual([...transport.files.keys()], [`${ROOT}/a.txt`]);
  assert.equal(transport.files.get(`${ROOT}/a.txt`).toString(), 'old');
  assert.deepEqual(res.leftovers, []);
  assert.deepEqual(res.applied, []);
});

test('failed cleanup is reported in leftovers', async () => {
  const a = item({ path: 'a.txt', server: 'old', target: 'new' });
  const base = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'old' },
    hooks: {
      afterWrite: () => {
        throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
      },
    },
  });
  const transport = {
    ...base,
    async remove() {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    },
  };
  const res = await run([write(a)], { transport });

  assert.equal(res.errors.length, 1);
  assert.equal(res.leftovers.length, 1);
  assert.match(res.leftovers[0], TMP_RE);
  assert.ok(base.files.has(res.leftovers[0]));
});

test('write failure without an error code is recorded as apply-failed and tmp is cleaned', async () => {
  const a = item({ path: 'a.txt', server: null, target: 'A' });
  const transport = createMemoryTransport({
    dirs: [ROOT],
    hooks: {
      afterWrite: () => {
        throw new Error('boom');
      },
    },
  });
  const res = await run([write(a)], { transport });
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'apply-failed');
  assert.deepEqual([...transport.files.keys()], []);
});

test('delete removes the file and reports progress', async () => {
  const it = item({ path: 'gone.txt', server: 'old', target: null });
  const transport = createMemoryTransport({ files: { [`${ROOT}/gone.txt`]: 'old' } });
  const ui = createScriptedUi();
  const res = await run([del(it)], { transport, ui, backupFiles: new Map([['gone.txt', 'originals/gone.txt']]) });

  assert.deepEqual(res.errors, []);
  assert.ok(!transport.files.has(`${ROOT}/gone.txt`));
  assert.deepEqual(transport.ops, [`remove ${ROOT}/gone.txt`]);
  assert.equal(res.applied[0].backupFile, 'originals/gone.txt');
  assert.deepEqual(
    ui.calls.filter(([n]) => n === 'progress').map(([, a]) => a),
    [{ type: 'delete', path: 'gone.txt', index: 1, total: 1 }],
  );
});

test('delete of a file that vanished meanwhile and was overwrite-approved is a no-op success', async () => {
  const it = item({ path: 'gone.txt', server: 'old', target: null });
  const transport = createMemoryTransport({ dirs: [ROOT] });
  const ui = createScriptedUi({ concurrent: { 'gone.txt': 'overwrite' } });
  const res = await run([del(it)], { transport, ui });

  assert.deepEqual(res.errors, []);
  assert.equal(res.applied.length, 1);
  assert.equal(res.applied[0].backupFile, null);
});

test('transport error on one file does not stop the others', async () => {
  const a = item({ path: 'a.txt', server: null, target: 'A' });
  const b = item({ path: 'b.txt', server: null, target: 'B' });
  const transport = createMemoryTransport({
    dirs: [ROOT],
    hooks: {
      beforeWrite: (p) => {
        if (p.includes('.a.txt.')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      },
    },
  });
  const res = await run([write(a), write(b)], { transport });

  assert.deepEqual(res.errors.map((e) => [e.path, e.code]), [['a.txt', 'ENOSPC']]);
  assert.deepEqual(res.applied.map((x) => x.item.path), ['b.txt']);
  assert.deepEqual([...transport.files.keys()], [`${ROOT}/b.txt`]);
});

// --- I1: a symlink at the target is never followed or replaced ---

test('a symlink now at the path is an error not-a-file: no question, no mutation', async () => {
  const w = item({ path: 'a.txt', server: 'old', target: 'new' });
  const d = item({ path: 'd.txt', server: 'old', target: null });
  const transport = createMemoryTransport({
    files: { '/srv/other/a.txt': 'old', '/srv/other/d.txt': 'old' },
    symlinks: { [`${ROOT}/a.txt`]: '/srv/other/a.txt', [`${ROOT}/d.txt`]: '/srv/other/d.txt' },
  });
  const ui = createScriptedUi({ concurrent: { 'a.txt': 'overwrite', 'd.txt': 'overwrite' } });
  const res = await run([write(w), del(d)], { transport, ui });

  assert.deepEqual(res.errors.map((e) => [e.path, e.code]), [['a.txt', 'not-a-file'], ['d.txt', 'not-a-file']]);
  assert.equal(ui.calls.filter(([n]) => n === 'resolveConcurrentChange').length, 0);
  assert.deepEqual(transport.ops, []);
  assert.equal(transport.files.get('/srv/other/a.txt').toString(), 'old');
});

// --- N3: per-file errors from the real transport keep their detail ---

test('N3: an IhadropError transport failure keeps op, path and detail in the per-file error', async () => {
  const it = item({ path: 'a.txt', server: null, target: 'A' });
  const base = createMemoryTransport({ dirs: [ROOT] });
  const transport = {
    ...base,
    async write(p) {
      throw new IhadropError('transport-failed', { op: 'write', path: p, detail: 'Permission denied' });
    },
  };
  const res = await run([write(it)], { transport });
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'transport-failed');
  assert.match(res.errors[0].detail, /^write \/var\/www\/example\/\.a\.txt\.ihadrop-tmp-[0-9a-f]{16}: Permission denied$/);
  const text = renderResult({
    status: 'failed', items: [], actions: [], declined: [], reminders: [],
    apply: res, verify: { ok: true, results: [] },
  }, createT('en'));
  assert.ok(text.includes('Permission denied'), text);
});

// --- I2: remove+rename fallback only when the transport says rename cannot overwrite ---

test('a rename error not marked cannotOverwrite is a per-file error: target kept, tmp cleaned', async () => {
  const it = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'old' },
    renameErrors: { [`${ROOT}/a.txt`]: 'EACCES' },
  });
  const res = await run([write(it)], { transport });

  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'EACCES');
  assert.ok(!transport.ops.includes(`remove ${ROOT}/a.txt`));
  assert.equal(transport.files.get(`${ROOT}/a.txt`).toString(), 'old');
  assert.deepEqual([...transport.files.keys()], [`${ROOT}/a.txt`]);
  assert.deepEqual(res.leftovers, []);
});

// --- I3: content about to be written must hash to the target oid ---

test('content not matching the target oid is never written: content-hash-mismatch', async () => {
  const it = { ...item({ path: 'a.txt', server: 'old', target: 'new' }), loadTarget: async () => Buffer.from('tampered') };
  const b = item({ path: 'b.txt', server: null, target: 'B' });
  const transport = createMemoryTransport({ files: { [`${ROOT}/a.txt`]: 'old' } });
  const res = await run([write(it), write(b)], { transport });

  assert.deepEqual(res.errors.map((e) => [e.path, e.code]), [['a.txt', 'content-hash-mismatch']]);
  assert.equal(transport.files.get(`${ROOT}/a.txt`).toString(), 'old');
  assert.ok(!transport.ops.some((o) => o.includes('a.txt')));
  assert.deepEqual(res.applied.map((x) => x.item.path), ['b.txt']);
});

// --- I7: the temp file is never more exposed than the file it replaces ---

test('overwriting an existing file creates the temp file with the target mode', async () => {
  const it = item({ path: 'a.txt', server: 'old', target: 'new', mode: 0o600 });
  let tmpMode = null;
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'old' },
    modes: { [`${ROOT}/a.txt`]: 0o600 },
    hooks: {
      afterWrite: async (p) => {
        if (TMP_RE.test(p)) tmpMode = (await transport.stat(p)).mode;
      },
    },
  });
  const res = await run([write(it)], { transport });

  assert.deepEqual(res.errors, []);
  assert.equal(tmpMode, 0o600);
  assert.equal(transport.writes.length, 1);
  assert.match(transport.writes[0].path, TMP_RE);
  assert.equal(transport.writes[0].mode, 0o600);
  assert.ok(transport.ops.includes(`chmod ${transport.writes[0].path} 600`)); // safety net kept
});

test('a new file is written without a mode (server default)', async () => {
  const it = item({ path: 'n.txt', server: null, target: 'x' });
  const transport = createMemoryTransport({ dirs: [ROOT] });
  await run([write(it)], { transport });
  assert.equal(transport.writes[0].mode, undefined);
});

// --- C1/C2: per-action outcome callback and the real pre-write server oid ---

const oid = (s) => gitBlobId(Buffer.from(s), ALGO);

test('onActionDone reports every finished action in order, before the next one starts', async () => {
  const a = item({ path: 'a.txt', server: 'old', target: 'new' });
  const b = item({ path: 'b.txt', server: null, target: 'B' });
  const c = item({ path: 'c.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'old', [`${ROOT}/c.txt`]: 'changed' },
    statErrors: { [`${ROOT}/b.txt`]: 'EIO' },
  });
  const ui = createScriptedUi({ concurrent: { 'c.txt': 'skip' } });
  const events = [];
  const res = await apply({
    actions: [write(a), write(b), write(c)],
    transport,
    backup: fakeBackup(),
    ui,
    algo: ALGO,
    signal: new AbortController().signal,
    backupFiles: new Map([['a.txt', 'originals/a.txt']]),
    onActionDone: async (o) => {
      events.push({ ...o, filesNow: transport.files.get(`${ROOT}/a.txt`).toString() });
    },
    ...ONE_AT_A_TIME,
  });

  assert.deepEqual(res.applied.map((x) => x.item.path), ['a.txt']);
  assert.deepEqual(events.map((e) => [e.path, e.result]), [['a.txt', 'ok'], ['b.txt', 'error'], ['c.txt', 'skipped']]);
  assert.equal(events[0].filesNow, 'new');
  assert.equal(events[0].backupFile, 'originals/a.txt');
  assert.equal(events[0].serverBefore, oid('old'));
  assert.equal(events[1].serverBefore, null); // stat failed: check-time value kept
});

test('applied and errored entries carry the pre-write oid seen at recheck (serverBefore)', async () => {
  // a: missing at check, created concurrently, overwritten
  const a = item({ path: 'a.txt', server: null, target: 'new' });
  // b: present at check, vanished concurrently, written anyway
  const b = item({ path: 'b.txt', server: 'old', target: 'new' });
  // c: present, unchanged, write fails after the tmp upload
  const c = item({ path: 'c.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'concurrent', [`${ROOT}/c.txt`]: 'old' },
    hooks: {
      afterWrite: (p) => {
        if (p.includes('.c.txt.')) throw Object.assign(new Error('x'), { code: 'EIO' });
      },
    },
  });
  const ui = createScriptedUi({ concurrent: { 'a.txt': 'overwrite', 'b.txt': 'overwrite' } });
  const backup = fakeBackup();
  const res = await run([write(a), write(b), write(c)], {
    transport, ui, backup, backupFiles: new Map([['b.txt', 'originals/b.txt'], ['c.txt', 'originals/c.txt']]),
  });

  const byPath = Object.fromEntries(res.applied.map((x) => [x.item.path, x]));
  assert.equal(byPath['a.txt'].serverBefore, oid('concurrent'));
  assert.equal(byPath['a.txt'].backupFile, 'originals/a.txt.refreshed');
  assert.equal(byPath['b.txt'].serverBefore, null);
  assert.equal(byPath['b.txt'].backupFile, null);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].path, 'c.txt');
  assert.equal(res.errors[0].serverBefore, oid('old'));
});

test('minor 5: resolveConcurrentChange is told the operation (delete or write)', async () => {
  const d = item({ path: 'gone.txt', server: 'old', target: null });
  const w = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({ files: { [`${ROOT}/gone.txt`]: 'changed', [`${ROOT}/a.txt`]: 'changed' } });
  const seen = [];
  const ui = {
    ...createScriptedUi(),
    async resolveConcurrentChange(it, ctx) {
      seen.push([it.path, ctx?.op]);
      return 'skip';
    },
  };
  await run([del(d), write(w)], { transport, ui });
  assert.deepEqual(seen, [['gone.txt', 'delete'], ['a.txt', 'write']]);
});

test('minor 2: onRefresh runs after the refresh, before the mutation; if it fails nothing is changed', async () => {
  const it = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({ files: { [`${ROOT}/a.txt`]: 'edited' } });
  const ui = createScriptedUi({ concurrent: { 'a.txt': 'overwrite' } });
  const seen = [];
  const res = await apply({
    actions: [write(it)], transport, backup: fakeBackup(), ui, algo: ALGO, signal: new AbortController().signal,
    onRefresh: async (o) => {
      seen.push({ ...o, ops: transport.ops.length });
      throw new Error('disk full');
    },
  });
  // round 4 I8: the refreshed server mode is recorded too
  assert.deepEqual(seen, [{
    path: 'a.txt', backupFile: 'originals/a.txt.refreshed', serverBefore: oid('edited'), serverMode: 0o644, ops: 0,
  }]);
  assert.equal(res.manifestFailed, true);
  assert.deepEqual(transport.ops, []);
  assert.equal(transport.files.get(`${ROOT}/a.txt`).toString(), 'edited');
});

test('N4: a failing onActionDone stops the run and returns the partial result flagged manifestFailed', async () => {
  const a = item({ path: 'a.txt', server: null, target: 'A' });
  const b = item({ path: 'b.txt', server: null, target: 'B' });
  const transport = createMemoryTransport({ dirs: [ROOT] });
  const res = await apply({
    actions: [write(a), write(b)],
    transport,
    backup: fakeBackup(),
    ui: createScriptedUi(),
    algo: ALGO,
    signal: new AbortController().signal,
    onActionDone: async () => {
      throw new Error('disk full');
    },
    ...ONE_AT_A_TIME,
  });
  assert.equal(res.manifestFailed, true);
  assert.equal(res.manifestError, 'disk full');
  assert.deepEqual(res.applied.map((x) => x.item.path), ['a.txt']);
  assert.equal(transport.files.has(`${ROOT}/b.txt`), false);
});

// --- round 4: I6 link down, mutationAttempted, m2 git child killed by Ctrl+C, m7 recheck before rename ---

test('I6: the first link-down error stops the run; the rest is not attempted', async () => {
  const a = item({ path: 'a.txt', server: null, target: 'A' });
  const b = item({ path: 'b.txt', server: null, target: 'B' });
  const c = item({ path: 'c.txt', server: null, target: 'C' });
  const transport = createMemoryTransport({
    dirs: [ROOT],
    hooks: {
      beforeWrite: (p) => {
        if (p.includes('.b.txt.')) transport.dropLink();
      },
    },
  });
  const done = [];
  const res = await apply({
    actions: [write(a), write(b), write(c)], transport, backup: fakeBackup(), ui: createScriptedUi(), algo: ALGO,
    signal: new AbortController().signal, onActionDone: async (o) => done.push([o.path, o.result]), ...ONE_AT_A_TIME,
  });
  assert.deepEqual(res.applied.map((x) => x.item.path), ['a.txt']);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].path, 'b.txt');
  assert.equal(res.errors[0].linkDown, true);
  assert.equal(res.linkDown, true);
  assert.deepEqual(res.notAttempted, ['c.txt']);
  assert.deepEqual(done, [['a.txt', 'ok'], ['b.txt', 'error']]);
});

test('I6: every error says whether the target may have been changed (mutationAttempted)', async () => {
  const a = item({ path: 'a.txt', server: 'old', target: 'new' }); // tmp upload fails: target untouched
  const b = item({ path: 'b.txt', server: 'old', target: 'new' }); // rename fails: target may be changed
  const d = item({ path: 'd.txt', server: 'old', target: null }); // remove fails
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'old', [`${ROOT}/b.txt`]: 'old', [`${ROOT}/d.txt`]: 'old' },
    renameErrors: { [`${ROOT}/b.txt`]: 'EACCES' },
    hooks: {
      beforeWrite: (p) => {
        if (p.includes('.a.txt.')) throw Object.assign(new Error('EIO: disk'), { code: 'EIO' });
      },
    },
  });
  const remove = transport.remove.bind(transport);
  transport.remove = async (p) => {
    if (p === `${ROOT}/d.txt`) throw Object.assign(new Error('EPERM: no'), { code: 'EPERM' });
    return remove(p);
  };
  const res = await run([write(a), write(b), del(d)], { transport });
  assert.deepEqual(res.errors.map((e) => [e.path, e.mutationAttempted]), [['a.txt', false], ['b.txt', true], ['d.txt', true]]);
});

test('I6: render lists only errors with mutationAttempted as "check by hand", target-removed first; not attempted listed', () => {
  const t = createT('en');
  const mk = (p, op) => ({ item: { path: p }, op });
  const result = {
    status: 'failed', reason: 'link-down', items: [], declined: [], reminders: [], backupId: 'X',
    actions: [mk('a.txt', 'write'), mk('b.txt', 'write'), mk('c.txt', 'write'), mk('d.txt', 'write')],
    apply: {
      applied: [], skipped: [], leftovers: [], aborted: false, linkDown: true, notAttempted: ['d.txt'],
      errors: [
        { path: 'a.txt', code: 'EIO', detail: 'x', mutationAttempted: false },
        { path: 'b.txt', code: 'EIO', detail: 'y', mutationAttempted: true },
        { path: 'c.txt', code: 'target-removed', detail: 'z', tmp: '/t', backupFile: 'originals/c.txt', mutationAttempted: true },
      ],
    },
    verify: { ok: true, results: [] },
  };
  const text = renderResult(result, t, { envName: 'stage' });
  assert.ok(text.includes(t('report.failed.link-down')), text);
  assert.ok(!text.includes(t('report.changed.write-error', { path: 'a.txt' })), text);
  assert.ok(text.includes(t('report.changed.write-error', { path: 'b.txt' })), text);
  const removed = text.indexOf(t('report.changed.target-removed', { path: 'c.txt' }));
  assert.ok(removed !== -1, text);
  assert.ok(removed < text.indexOf(t('report.changed.write-error', { path: 'b.txt' })), text);
  assert.ok(text.includes(t('report.not-attempted', { count: 1 })), text);
  assert.ok(text.includes('  d.txt'), text);
});

test('m2: content loading failing after Ctrl+C is a stop, not an error: not attempted, left pending', async () => {
  const ac = new AbortController();
  const it = item({ path: 'a.txt', server: 'old', target: 'new' });
  it.loadTarget = async () => {
    ac.abort();
    throw new Error('git cat-file killed by SIGINT');
  };
  const transport = createMemoryTransport({ files: { [`${ROOT}/a.txt`]: 'old' } });
  const done = [];
  const res = await apply({
    actions: [write(it)], transport, backup: fakeBackup(), ui: createScriptedUi(), algo: ALGO, signal: ac.signal,
    onActionDone: async (o) => done.push([o.path, o.result, o.reason]),
  });
  assert.equal(res.aborted, true);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.notAttempted, ['a.txt']);
  assert.deepEqual(transport.ops, []);
  // no record: the item stays 'pending' (never touched), not a "user abort"
  assert.deepEqual(done, []);
});

test('m7: a change after the tmp upload is caught right before the rename; skip removes the tmp file', async () => {
  const it = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'old' },
    hooks: {
      afterWrite: (p) => {
        if (p.includes('.a.txt.ihadrop-tmp-')) transport.files.set(`${ROOT}/a.txt`, Buffer.from('hotfix'));
      },
    },
  });
  const ui = createScriptedUi({ concurrent: { 'a.txt': 'skip' } });
  const res = await run([write(it)], { transport, ui });
  assert.equal(ui.calls.filter(([n]) => n === 'resolveConcurrentChange').length, 1);
  assert.deepEqual(res.skipped.map((x) => x.item.path), ['a.txt']);
  assert.equal(transport.files.get(`${ROOT}/a.txt`).toString(), 'hotfix');
  assert.deepEqual([...transport.files.keys()].filter((k) => TMP_RE.test(k)), []);
  assert.ok(!transport.ops.some((o) => o.startsWith('rename')), transport.ops.join());
});

test('m7: overwrite at the second recheck refreshes the backup before the rename', async () => {
  const it = item({ path: 'a.txt', server: 'old', target: 'new' });
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'old' },
    hooks: {
      afterWrite: (p) => {
        if (p.includes('.a.txt.ihadrop-tmp-')) transport.files.set(`${ROOT}/a.txt`, Buffer.from('hotfix'));
      },
    },
  });
  const ui = createScriptedUi({ concurrent: { 'a.txt': 'overwrite' } });
  const backup = fakeBackup();
  const refreshed = [];
  const res = await apply({
    actions: [write(it)], transport, backup, ui, algo: ALGO, signal: new AbortController().signal,
    onRefresh: async (o) => refreshed.push([o.serverBefore, transport.ops.some((x) => x.startsWith('rename'))]),
  });
  assert.deepEqual(res.applied.map((x) => [x.item.path, x.serverBefore]), [['a.txt', oid('hotfix')]]);
  assert.deepEqual(backup.saved.map(([r, b]) => [r, b.toString()]), [['a.txt', 'hotfix']]);
  assert.deepEqual(refreshed, [[oid('hotfix'), false]]);
  assert.equal(transport.files.get(`${ROOT}/a.txt`).toString(), 'new');
});

// --- parallel upload ---

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('parallel: up to `concurrency` uploads at a time, results in action order', async () => {
  let inFlight = 0;
  let peak = 0;
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  // later files finish first: the result must still follow the action order
  const delays = Object.fromEntries(names.map((n, i) => [n, names.length - i]));
  const transport = createMemoryTransport({
    dirs: [ROOT],
    hooks: {
      beforeWrite: async (p) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        const name = p.split('/').pop().split('.')[1];
        for (let k = 0; k < delays[name]; k += 1) await tick();
      },
      afterWrite: async () => {
        inFlight -= 1;
      },
    },
  });
  const actions = names.map((n) => write(item({ path: `${n}.txt`, server: null, target: n.toUpperCase() })));
  const done = [];
  const res = await apply({
    actions, transport, backup: fakeBackup(), ui: createScriptedUi(), algo: ALGO,
    signal: new AbortController().signal, concurrency: 3, onActionDone: async (o) => done.push(o.path),
  });
  assert.equal(peak, 3);
  assert.deepEqual(res.applied.map((x) => x.item.path), names.map((n) => `${n}.txt`));
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.notAttempted, []);
  assert.equal(res.aborted, false);
  for (const n of names) assert.equal(transport.files.get(`${ROOT}/${n}.txt`).toString(), n.toUpperCase());
  assert.deepEqual([...done].sort(), names.map((n) => `${n}.txt`)); // every action recorded once
  assert.ok(![...transport.files.keys()].some((k) => TMP_RE.test(k)));
});

test('parallel: related paths run one after the other (delete x, then write x/y)', async () => {
  const transport = createMemoryTransport({ files: { [`${ROOT}/x`]: 'old file' } });
  // a slow delete: started together, the write of x/y would find x still a file
  const remove = transport.remove.bind(transport);
  transport.remove = async (p) => {
    for (let k = 0; k < 20; k += 1) await tick();
    return remove(p);
  };
  const res = await apply({
    actions: [del(item({ path: 'x', server: 'old file', target: null })), write(item({ path: 'x/y', server: null, target: 'Y' }))],
    transport, backup: fakeBackup(), ui: createScriptedUi(), algo: ALGO, signal: new AbortController().signal, concurrency: 4,
  });
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.applied.map((x) => x.item.path), ['x', 'x/y']);
  assert.equal(transport.files.get(`${ROOT}/x/y`).toString(), 'Y');
  const ops = transport.ops.map((o) => o.split(' ').slice(0, 2).join(' '));
  assert.ok(ops.indexOf(`remove ${ROOT}/x`) < ops.indexOf(`mkdirp ${ROOT}/x`), transport.ops.join('\n'));
});

test('parallel: questions and record callbacks never overlap', async () => {
  const names = ['a', 'b', 'c', 'd'];
  const files = Object.fromEntries(names.map((n) => [`${ROOT}/${n}.txt`, 'changed meanwhile']));
  const transport = createMemoryTransport({ files });
  let asking = 0;
  let askPeak = 0;
  let recording = 0;
  let recordPeak = 0;
  const ui = {
    ...createScriptedUi(),
    async resolveConcurrentChange() {
      asking += 1;
      askPeak = Math.max(askPeak, asking);
      await tick();
      asking -= 1;
      return 'overwrite';
    },
  };
  const slowRecord = async () => {
    recording += 1;
    recordPeak = Math.max(recordPeak, recording);
    await tick();
    recording -= 1;
  };
  const actions = names.map((n) => write(item({ path: `${n}.txt`, server: 'old', target: 'new' })));
  const res = await apply({
    actions, transport, backup: fakeBackup(), ui, algo: ALGO, signal: new AbortController().signal, concurrency: 4,
    onRefresh: slowRecord, onTmp: slowRecord, onActionDone: slowRecord,
  });
  assert.equal(res.applied.length, 4);
  assert.equal(askPeak, 1);
  assert.equal(recordPeak, 1);
});

test('parallel: "quit" at a question stops a file waiting right behind it before it is touched', async () => {
  let asked;
  const questionAsked = new Promise((resolve) => {
    asked = resolve;
  });
  const transport = createMemoryTransport({ files: { [`${ROOT}/a.txt`]: 'changed meanwhile', [`${ROOT}/b.txt`]: 'old' } });
  const a = item({ path: 'a.txt', server: 'old', target: 'new' });
  const b = item({ path: 'b.txt', server: 'old', target: 'new' });
  const loadB = b.loadTarget;
  // b reaches its turn only once the question about a is open
  b.loadTarget = async () => {
    await questionAsked;
    return loadB();
  };
  const scripted = createScriptedUi();
  const ui = {
    ...scripted,
    async resolveConcurrentChange() {
      asked();
      for (let k = 0; k < 5; k += 1) await tick();
      return 'abort';
    },
  };
  const done = [];
  const res = await apply({
    actions: [write(a), write(b)], transport, backup: fakeBackup(), ui, algo: ALGO,
    signal: new AbortController().signal, concurrency: 4, onActionDone: async (o) => done.push([o.path, o.result, o.reason]),
  });
  assert.equal(res.aborted, true);
  assert.deepEqual(res.applied, []);
  // both targets untouched: the one quit at and the one behind it
  assert.deepEqual(res.notAttempted, ['a.txt', 'b.txt']);
  assert.equal(transport.files.get(`${ROOT}/b.txt`).toString(), 'old');
  assert.deepEqual(transport.ops, []);
  // no "writing b.txt" line for a file that was never written
  assert.deepEqual(scripted.calls.filter(([n]) => n === 'progress'), []);
  // the quit is recorded as the user's; b stays pending (no record)
  assert.deepEqual(done, [['a.txt', 'skipped', 'user-abort']]);
});

/** Returns [promise, resolve]. */
function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return [promise, resolve];
}

test('parallel: Ctrl+C never puts a file being uploaded in place; every file is whole or untouched', async () => {
  const controller = new AbortController();
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const transport = createMemoryTransport({
    dirs: [ROOT],
    hooks: {
      afterWrite: async (p) => {
        if (p.includes('.a.txt.')) controller.abort();
      },
    },
  });
  const actions = names.map((n) => write(item({ path: `${n}.txt`, server: null, target: n })));
  const res = await apply({
    actions, transport, backup: fakeBackup(), ui: createScriptedUi(), algo: ALGO, signal: controller.signal, concurrency: 2,
  });
  assert.equal(res.aborted, true);
  // a.txt was being uploaded when Ctrl+C came: its target was not touched
  assert.ok(res.notAttempted.includes('a.txt'));
  assert.equal(transport.files.has(`${ROOT}/a.txt`), false);
  const written = res.applied.map((x) => x.item.path);
  assert.deepEqual([...written, ...res.notAttempted].sort(), names.map((n) => `${n}.txt`));
  for (const n of names) {
    const content = transport.files.get(`${ROOT}/${n}.txt`);
    if (written.includes(`${n}.txt`)) assert.equal(content.toString(), n);
    else assert.equal(content, undefined);
  }
  assert.ok(![...transport.files.keys()].some((k) => TMP_RE.test(k)));
});

test('parallel: "quit" while another file is uploading leaves that file\'s target untouched', async () => {
  const [bUploading, bStarted] = deferred();
  const [answered, answer] = deferred();
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'changed meanwhile', [`${ROOT}/b.txt`]: 'old' },
    hooks: {
      // b's temp file upload is under way while the question about a is open
      beforeWrite: async (p) => {
        if (!p.includes('.b.txt.')) return;
        bStarted();
        await answered;
      },
    },
  });
  // a is looked at only once b's upload has started, so b got its turn first
  const lstat = transport.lstat.bind(transport);
  transport.lstat = async (p) => {
    if (p === `${ROOT}/a.txt`) await bUploading;
    return lstat(p);
  };
  const ui = {
    ...createScriptedUi(),
    async resolveConcurrentChange() {
      setImmediate(answer); // b's upload finishes right after the quit
      return 'abort';
    },
  };
  const res = await apply({
    actions: [write(item({ path: 'a.txt', server: 'old', target: 'new' })), write(item({ path: 'b.txt', server: 'old', target: 'new' }))],
    transport, backup: fakeBackup(), ui, algo: ALGO, signal: new AbortController().signal, concurrency: 4,
  });
  assert.equal(res.aborted, true);
  assert.deepEqual(res.applied, []);
  assert.deepEqual(res.notAttempted, ['a.txt', 'b.txt']);
  assert.equal(transport.files.get(`${ROOT}/b.txt`).toString(), 'old');
  assert.ok(!transport.ops.some((o) => o.startsWith('rename')), transport.ops.join('\n'));
  assert.ok(![...transport.files.keys()].some((k) => TMP_RE.test(k)));
});

test('parallel: a question still waiting when the run stops is never shown', async () => {
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'changed meanwhile', [`${ROOT}/b.txt`]: 'changed meanwhile' },
  });
  const asked = [];
  const ui = {
    ...createScriptedUi(),
    async resolveConcurrentChange(it) {
      asked.push(it.path);
      for (let k = 0; k < 5; k += 1) await tick(); // b's question queues up behind this one
      return 'abort';
    },
  };
  const res = await apply({
    actions: [write(item({ path: 'a.txt', server: 'old', target: 'new' })), write(item({ path: 'b.txt', server: 'old', target: 'new' }))],
    transport, backup: fakeBackup(), ui, algo: ALGO, signal: new AbortController().signal, concurrency: 4,
  });
  assert.deepEqual(asked, ['a.txt']);
  assert.deepEqual(res.notAttempted, ['a.txt', 'b.txt']);
  assert.deepEqual(transport.ops, []);
});

test('parallel: "overwrite" given after another file lost the link is a stop, not recorded as a user abort', async () => {
  const [linkLost, recordedLoss] = deferred();
  const [aUploading, aStarted] = deferred();
  const [bAsked, askedB] = deferred();
  const transport = createMemoryTransport({
    files: { [`${ROOT}/a.txt`]: 'old', [`${ROOT}/b.txt`]: 'changed meanwhile' },
    hooks: {
      // the link drops while the question about b is open
      beforeWrite: async (p) => {
        if (!p.includes('.a.txt.')) return;
        aStarted();
        await bAsked;
        transport.dropLink();
      },
    },
  });
  // b's question must not hold the UI turn before a's progress line got it
  const lstat = transport.lstat.bind(transport);
  transport.lstat = async (p) => {
    if (p === `${ROOT}/b.txt`) await aUploading;
    return lstat(p);
  };
  const ui = {
    ...createScriptedUi(),
    async resolveConcurrentChange() {
      askedB();
      await linkLost; // the human answers after a's failure was recorded
      await tick();
      return 'overwrite';
    },
  };
  const done = [];
  const res = await apply({
    actions: [write(item({ path: 'a.txt', server: 'old', target: 'new' })), write(item({ path: 'b.txt', server: 'old', target: 'new' }))],
    transport, backup: fakeBackup(), ui, algo: ALGO, signal: new AbortController().signal, concurrency: 4,
    onActionDone: async (o) => {
      done.push([o.path, o.result, o.reason]);
      if (o.path === 'a.txt') recordedLoss();
    },
  });
  assert.equal(res.linkDown, true);
  assert.equal(res.aborted, false);
  assert.deepEqual(res.notAttempted, ['b.txt']);
  assert.deepEqual(done, [['a.txt', 'error', undefined]]);
  assert.equal(transport.files.get(`${ROOT}/b.txt`).toString(), 'changed meanwhile');
});

test('parallel: an unexpected failure stops the other files and is thrown only once nothing is in flight', async () => {
  const [aUploading, aStarted] = deferred();
  const transport = createMemoryTransport({
    dirs: [ROOT],
    hooks: {
      beforeWrite: async (p) => {
        if (!p.includes('.a.txt.')) return;
        aStarted();
        for (let k = 0; k < 10; k += 1) await tick();
      },
    },
  });
  transport.files.set(`${ROOT}/b.txt`, Buffer.from('changed meanwhile'));
  // b is looked at only once a is uploading, so a's progress turn came first
  const lstat = transport.lstat.bind(transport);
  transport.lstat = async (p) => {
    if (p === `${ROOT}/b.txt`) await aUploading;
    return lstat(p);
  };
  // b fails outside the per-file error handling: the record of its refreshed
  // backup throws something that even errorDetail cannot read
  const broken = {};
  Object.defineProperty(broken, 'message', {
    get() {
      throw new Error('boom');
    },
  });
  const actions = [
    write(item({ path: 'a.txt', server: null, target: 'A' })),
    write(item({ path: 'b.txt', server: 'old', target: 'B' })),
  ];
  const run = apply({
    actions, transport, backup: fakeBackup(), ui: createScriptedUi({ concurrent: { 'b.txt': 'overwrite' } }), algo: ALGO,
    signal: new AbortController().signal, concurrency: 4,
    onRefresh: async () => {
      throw broken;
    },
  });
  await assert.rejects(run, /boom/);
  // nothing keeps running after the error: no further server operation
  const opsAtThrow = transport.ops.length;
  for (let k = 0; k < 30; k += 1) await tick();
  assert.equal(transport.ops.length, opsAtThrow);
  // a was stopped too: its target untouched, its temp file removed
  assert.equal(transport.files.has(`${ROOT}/a.txt`), false);
  assert.ok(![...transport.files.keys()].some((k) => TMP_RE.test(k)));
});

test('parallel: related paths also wait the other way round (delete x/y, then write x)', async () => {
  const transport = createMemoryTransport({ files: { [`${ROOT}/x/y`]: 'old' } });
  const events = [];
  const remove = transport.remove.bind(transport);
  transport.remove = async (p) => {
    for (let k = 0; k < 20; k += 1) await tick();
    await remove(p);
    events.push(`removed ${p}`);
  };
  const lstat = transport.lstat.bind(transport);
  transport.lstat = async (p) => {
    events.push(`lstat ${p}`);
    return lstat(p);
  };
  await apply({
    actions: [del(item({ path: 'x/y', server: 'old', target: null })), write(item({ path: 'x', server: null, target: 'X' }))],
    transport, backup: fakeBackup(), ui: createScriptedUi(), algo: ALGO, signal: new AbortController().signal, concurrency: 4,
  });
  // x is not even looked at before the delete inside it has finished
  const removed = events.indexOf(`removed ${ROOT}/x/y`);
  const firstLookAtX = events.indexOf(`lstat ${ROOT}/x`);
  assert.ok(removed !== -1 && firstLookAtX > removed, events.join('\n'));
});
