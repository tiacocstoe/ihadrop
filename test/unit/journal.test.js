import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBackup, listBackups, loadBackup } from '../../src/engine/backup.js';
import { executePlan } from '../../src/engine/execute.js';
import { recordPendingScript } from '../../src/engine/audit-store.js';
import { runRollback } from '../../src/engine/rollback.js';
import { gitBlobId } from '../../src/hash.js';
import { createMemoryTransport } from '../helpers/memory-transport.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';

// Round 4: I5 journal, I4 persisted errors/leftovers/verify, I8 serverMode, m6 user-abort.

const ALGO = 'sha1';
const WEBROOT = '/var/www/example';
const NOW = new Date(2026, 10, 15, 12, 0, 0);
const at = (rel) => `${WEBROOT}/${rel}`;
const oid = (s) => gitBlobId(Buffer.from(s), ALGO);

const ENV = {
  name: 'stage', host: 'example.com', port: 22, protocol: 'sftp', webroot: WEBROOT, branch: 'main',
  confirmWord: 'stage', username: 'deploy',
};
const CONFIG = { project: 'shop', localRoot: '.', exclude: [], env: ENV };

async function tmp() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'ihadrop-journal-'));
}

/** A change as buildChanges makes it, from strings (null = absent). */
function change(p, before, target) {
  return {
    path: p,
    repoPath: p,
    before: before === null ? null : oid(before),
    target: target === null ? null : oid(target),
    loadBefore: before === null ? null : async () => Buffer.from(before),
    loadTarget: target === null ? null : async () => Buffer.from(target),
  };
}

// Tests of where a run stops ("a done, b untouched") pass applyConcurrency: 1.
function run({ changes, transport, ui, dataDir, signal = new AbortController().signal, applyConcurrency }) {
  return executePlan({
    applyConcurrency,
    changes, transport, algo: ALGO, ui, signal, makeDiff: async () => ({ vsBefore: null, vsTarget: null }),
    dataDir, now: () => NOW, user: 'deploy', startedAt: NOW.toISOString(), kind: 'deploy', project: 'shop',
    env: ENV, extra: { range: { base: 'a'.repeat(40), head: 'b'.repeat(40) } }, showCheckExtra: {},
  });
}

const backupDir = (dataDir, id) => path.join(dataDir, 'backups', 'shop', 'stage', id);
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const readJournal = async (dir) => (await fs.readFile(path.join(dir, 'journal.jsonl'), 'utf8'))
  .trimEnd().split('\n').map((l) => JSON.parse(l));

// --- backup.js: appendJournal and the merged view ---

test('I5: appendJournal appends one fsynced JSON line per call, 0600', async () => {
  const dataDir = await tmp();
  const events = [];
  const fsi = {
    ...fs,
    open: async (p, ...rest) => {
      const h = await fs.open(p, ...rest);
      return {
        writeFile: async (d) => {
          events.push(`write:${path.basename(p)}`);
          return h.writeFile(d);
        },
        sync: async () => {
          events.push(`${(await h.stat()).isDirectory() ? 'dirsync' : 'sync'}:${path.basename(p)}`);
          return h.sync();
        },
        stat: () => h.stat(),
        close: () => h.close(),
      };
    },
  };
  const b = await createBackup({ dataDir, project: 'shop', env: 'stage', now: NOW, fsImpl: fsi, platform: 'linux' });
  events.length = 0;
  await b.appendJournal({ type: 'item', path: 'a.txt', result: 'ok' });
  await b.appendJournal({ type: 'item', path: 'b.txt', result: 'error' });
  assert.deepEqual(events.slice(0, 2), ['write:journal.jsonl', 'sync:journal.jsonl']);
  // the new file's directory entry is made durable once
  assert.equal(events.filter((e) => e === `dirsync:${b.id}`).length, 1);
  assert.deepEqual(events.slice(-2), ['write:journal.jsonl', 'sync:journal.jsonl']);
  assert.deepEqual(await readJournal(b.dir), [
    { type: 'item', path: 'a.txt', result: 'ok' },
    { type: 'item', path: 'b.txt', result: 'error' },
  ]);
  assert.equal((await fs.stat(path.join(b.dir, 'journal.jsonl'))).mode & 0o777, 0o600);
});

test('I5: loadBackup merges journal lines over the manifest; last line per path wins; truncated last line ignored', async () => {
  const dataDir = await tmp();
  const b = await createBackup({ dataDir, project: 'shop', env: 'stage', now: NOW });
  await b.writeManifest({
    id: b.id, status: 'started', startedAt: NOW.toISOString(), kind: 'deploy',
    items: [
      { path: 'a.txt', result: 'pending', backupFile: 'originals/a.txt', serverBefore: null },
      { path: 'b.txt', result: 'pending', backupFile: null, serverBefore: null },
    ],
  });
  await b.appendJournal({ type: 'item', path: 'a.txt', result: 'pending', backupFile: 'originals/a.txt', serverBefore: oid('x'), serverMode: 0o640 });
  await b.appendJournal({ type: 'item', path: 'a.txt', result: 'ok', backupFile: 'originals/a.txt', serverBefore: oid('x') });
  await b.appendJournal({ type: 'item', path: 'ghost.txt', result: 'ok' }); // unknown path: ignored
  await b.appendJournal({ type: 'item', path: 'b.txt', result: 'error', error: { code: 'EIO', detail: 'disk', mutationAttempted: true }, leftovers: ['/var/www/example/.b.txt.tmp'] });
  await b.appendJournal({ type: 'item', path: 'a.txt', __proto__x: 1, polluted: 'no' });
  await fs.appendFile(path.join(b.dir, 'journal.jsonl'), '{"type":"item","path":"b.txt","res'); // crash mid-line

  const { manifest } = await loadBackup({ dataDir, project: 'shop', ref: b.id });
  const byPath = Object.fromEntries(manifest.items.map((i) => [i.path, i]));
  assert.equal(manifest.items.length, 2);
  assert.equal(byPath['a.txt'].result, 'ok');
  assert.equal(byPath['a.txt'].serverBefore, oid('x'));
  assert.equal(byPath['a.txt'].serverMode, 0o640);
  assert.equal(byPath['a.txt'].polluted, undefined); // only known fields are merged
  assert.equal(byPath['b.txt'].result, 'error');
  assert.deepEqual(byPath['b.txt'].error, { code: 'EIO', detail: 'disk', mutationAttempted: true });
  assert.deepEqual(manifest.leftovers, ['/var/www/example/.b.txt.tmp']);
  assert.equal(manifest.status, 'started');

  const list = await listBackups({ dataDir, project: 'shop' });
  assert.deepEqual(list.map((x) => [x.id, x.status]), [[b.id, 'started']]);
});

test('I5: a broken journal line that is not the last one makes the backup corrupt', async () => {
  const dataDir = await tmp();
  const b = await createBackup({ dataDir, project: 'shop', env: 'stage', now: NOW });
  await b.writeManifest({ id: b.id, status: 'started', items: [{ path: 'a.txt', result: 'pending' }] });
  await fs.writeFile(path.join(b.dir, 'journal.jsonl'), 'garbage\n{"type":"item","path":"a.txt","result":"ok"}\n');
  await assert.rejects(loadBackup({ dataDir, project: 'shop', ref: b.id }), { code: 'backup-manifest-corrupt' });
});

// --- execute.js: journal during the run ---

test('I5: during the run manifest.json stays as written at start; outcomes go to the journal before the next action', async () => {
  const dataDir = await tmp();
  let snapshot = null;
  const transport = createMemoryTransport({
    files: { [at('a.txt')]: 'a1', [at('b.txt')]: 'b1' },
    hooks: {
      beforeWrite: async (p) => {
        if (!p.includes('.b.txt.')) return;
        const [id] = await fs.readdir(path.join(dataDir, 'backups', 'shop', 'stage'));
        const dir = backupDir(dataDir, id);
        snapshot = {
          manifest: await readJson(path.join(dir, 'manifest.json')),
          journal: await readJournal(dir),
          merged: (await loadBackup({ dataDir, project: 'shop', ref: id })).manifest,
        };
      },
    },
  });
  const res = await run({
    changes: [change('a.txt', 'a1', 'a2'), change('b.txt', 'b1', 'b2')], transport, dataDir,
    ui: createScriptedUi({ word: 'stage' }), applyConcurrency: 1,
  });
  assert.equal(res.status, 'done');
  assert.equal(snapshot.manifest.status, 'started');
  assert.deepEqual(snapshot.manifest.items.map((i) => i.result), ['pending', 'pending']);
  // each temp file name is recorded before the file is created
  assert.deepEqual(snapshot.journal.map((l) => [l.type, l.path, l.result]),
    [['tmp', 'a.txt', undefined], ['item', 'a.txt', 'ok'], ['tmp', 'b.txt', undefined]]);
  // the merged view at crash time says a.txt is done
  assert.deepEqual(snapshot.merged.items.map((i) => i.result), ['ok', 'pending']);
  // ... and that the temp file of b.txt may still be on the server
  assert.deepEqual(snapshot.merged.staleTmp, [snapshot.journal[2].tmp]);
  assert.match(snapshot.merged.staleTmp[0], /^\/var\/www\/example\/\.b\.txt\.ihadrop-tmp-[0-9a-f]{16}$/);
  // a finished run has none
  assert.equal((await loadBackup({ dataDir, project: 'shop', ref: res.backupId })).manifest.staleTmp, undefined);
});

test('a later run reports temp files an interrupted run left on the server, only while they exist', async () => {
  const dataDir = await tmp();
  const dir = path.join(dataDir, 'backups', 'shop', 'stage', '2026-11-14_090000');
  await fs.mkdir(dir, { recursive: true });
  const stale = at('.b.txt.ihadrop-tmp-0123456789abcdef');
  const gone = at('.c.txt.ihadrop-tmp-fedcba9876543210');
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({
    id: '2026-11-14_090000', kind: 'deploy', status: 'started',
    items: [{ path: 'b.txt', op: 'write', result: 'pending' }, { path: 'c.txt', op: 'write', result: 'pending' }],
  }));
  await fs.writeFile(path.join(dir, 'journal.jsonl'), [
    { type: 'tmp', path: 'b.txt', tmp: stale },
    { type: 'tmp', path: 'c.txt', tmp: gone },
    { type: 'tmp', path: 'b.txt', tmp: '/etc/passwd' }, // not a temp file name: ignored
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');

  const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1', [stale]: 'half' } });
  const ui = createScriptedUi({ word: 'stage' });
  const res = await run({ changes: [change('a.txt', 'a1', 'a2')], transport, dataDir, ui });
  assert.equal(res.status, 'done');
  const expected = [{ id: '2026-11-14_090000', path: stale }];
  assert.deepEqual(res.staleTmp, expected);
  assert.deepEqual(ui.calls.find(([n]) => n === 'showCheck')[1].staleTmp, expected);
  assert.equal(transport.files.get(stale).toString(), 'half'); // reported, never removed
});

test('a later run reports audit scripts whose removal was never confirmed, only while they exist', async () => {
  const dataDir = await tmp();
  const left = '/var/www/ihadrop-audit.php';
  const gone = `${WEBROOT}/ihadrop-audit.php`;
  await recordPendingScript({ dataDir, project: 'shop', env: 'stage', path: left });
  await recordPendingScript({ dataDir, project: 'shop', env: 'stage', path: gone });
  const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1', [left]: '<?php' } });
  const ui = createScriptedUi({ word: 'stage' });
  const res = await run({ changes: [change('a.txt', 'a1', 'a2')], transport, dataDir, ui });
  assert.equal(res.status, 'done');
  assert.deepEqual(res.staleAuditScripts, [left]);
  assert.deepEqual(ui.calls.find(([n]) => n === 'showCheck')[1].staleAuditScripts, [left]);
  assert.equal(transport.files.get(left).toString(), '<?php'); // reported, never removed
});

test('a corrupt pending audit record does not stop the deploy but is surfaced in the check', async () => {
  const dataDir = await tmp();
  const dir = path.join(dataDir, 'audits', 'shop', 'stage', 'pending');
  await fs.mkdir(dir, { recursive: true });
  const broken = path.join(dir, 'broken.json');
  await fs.writeFile(broken, 'not json');
  const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1' } });
  const ui = createScriptedUi({ word: 'stage' });
  const res = await run({ changes: [change('a.txt', 'a1', 'a2')], transport, dataDir, ui });
  assert.equal(res.status, 'done');
  assert.equal(res.pendingInvalid, broken);
  assert.equal(res.staleAuditScripts, undefined);
  assert.equal(ui.calls.find(([n]) => n === 'showCheck')[1].pendingInvalid, broken);
});

test('no pending audit scripts: no staleAuditScripts in the check', async () => {
  const dataDir = await tmp();
  const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1' } });
  const ui = createScriptedUi({ word: 'stage' });
  const res = await run({ changes: [change('a.txt', 'a1', 'a2')], transport, dataDir, ui });
  assert.equal(res.staleAuditScripts, undefined);
  assert.equal('staleAuditScripts' in ui.calls.find(([n]) => n === 'showCheck')[1], false);
});

test('a journal that cannot record the temp file name stops the run before anything is uploaded', async () => {
  const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1', [at('b.txt')]: 'b1' } });
  const { apply } = await import('../../src/engine/apply.js');
  const item = (p, before, target) => ({
    ...change(p, before, target), remotePath: at(p), server: { oid: oid(before), mode: 0o644, content: Buffer.from(before) },
  });
  const out = await apply({
    actions: [{ item: item('a.txt', 'a1', 'a2'), op: 'write', decision: 'auto' }, { item: item('b.txt', 'b1', 'b2'), op: 'write', decision: 'auto' }],
    transport, backup: {}, ui: createScriptedUi({}), algo: ALGO,
    onTmp: async () => { throw new Error('disk full'); },
  });
  assert.equal(out.manifestFailed, true);
  assert.equal(out.manifestError, 'disk full');
  assert.deepEqual(out.notAttempted, ['a.txt', 'b.txt']);
  assert.deepEqual([...transport.files.keys()].sort(), [at('a.txt'), at('b.txt')]);
  assert.equal(transport.files.get(at('a.txt')).toString(), 'a1');
});

test('I5: perf sanity: 2000 actions write the manifest only twice (start and end), one journal line each', async () => {
  const dataDir = await tmp();
  const changes = [];
  for (let i = 0; i < 2000; i += 1) changes.push(change(`f/${i}.txt`, null, `c${i}`));
  const inodes = new Set();
  let firstWrite = true;
  const transport = createMemoryTransport({
    dirs: [WEBROOT],
    hooks: {
      beforeWrite: async () => {
        if (!firstWrite) return;
        firstWrite = false;
        const [id] = await fs.readdir(path.join(dataDir, 'backups', 'shop', 'stage'));
        inodes.add((await fs.stat(path.join(backupDir(dataDir, id), 'manifest.json'))).ino);
      },
    },
  });
  const origRead = transport.read.bind(transport);
  let verifyStarted = false;
  transport.read = async (p) => {
    // verify reads every written file: the manifest must still be the start one
    if (!verifyStarted && transport.files.size === 2000) {
      verifyStarted = true;
      const [id] = await fs.readdir(path.join(dataDir, 'backups', 'shop', 'stage'));
      inodes.add((await fs.stat(path.join(backupDir(dataDir, id), 'manifest.json'))).ino);
    }
    return origRead(p);
  };
  const res = await run({ changes, transport, dataDir, ui: createScriptedUi({ word: 'stage' }) });
  assert.equal(res.status, 'done');
  assert.equal(inodes.size, 1, 'manifest.json was rewritten during the run');
  const dir = backupDir(dataDir, res.backupId);
  const journal = await readJournal(dir);
  assert.equal(journal.filter((l) => l.type === 'item').length, 2000);
  const final = await readJson(path.join(dir, 'manifest.json'));
  assert.equal(final.status, 'done');
  assert.ok(final.items.every((i) => i.result === 'ok'));
});

test('I4: a failing run persists per-item error, verify result, leftovers and a verify summary', async () => {
  const dataDir = await tmp();
  const transport = createMemoryTransport({
    files: { [at('a.txt')]: 'a1', [at('b.txt')]: 'b1' },
    hooks: {
      afterWrite: (p) => {
        if (p.includes('.a.txt.')) throw Object.assign(new Error('EIO: disk'), { code: 'EIO' });
      },
    },
  });
  const remove = transport.remove.bind(transport);
  transport.remove = async (p) => {
    if (p.includes('.a.txt.ihadrop-tmp-')) throw Object.assign(new Error('EACCES: no'), { code: 'EACCES' });
    return remove(p);
  };
  const res = await run({
    changes: [change('a.txt', 'a1', 'a2'), change('b.txt', 'b1', 'b2')], transport, dataDir,
    ui: createScriptedUi({ word: 'stage' }),
  });
  assert.equal(res.status, 'failed');
  for (const manifest of [
    await readJson(path.join(backupDir(dataDir, res.backupId), 'manifest.json')),
    (await loadBackup({ dataDir, project: 'shop', ref: res.backupId })).manifest,
  ]) {
    const byPath = Object.fromEntries(manifest.items.map((i) => [i.path, i]));
    assert.equal(byPath['a.txt'].result, 'error');
    assert.equal(byPath['a.txt'].error.code, 'EIO');
    assert.match(byPath['a.txt'].error.detail, /disk/);
    assert.equal(byPath['a.txt'].error.mutationAttempted, false);
    assert.equal(byPath['b.txt'].verify, 'ok');
    assert.equal(manifest.leftovers.length, 1);
    assert.match(manifest.leftovers[0], /\.a\.txt\.ihadrop-tmp-/);
    assert.deepEqual(manifest.verify, { ok: true, failed: 0 });
  }
});

test('I4: target-removed keeps tmp in the persisted error', async () => {
  const dataDir = await tmp();
  const base = createMemoryTransport({ files: { [at('a.txt')]: 'a1' }, failRename: true });
  let renames = 0;
  const transport = {
    ...base,
    async rename(f, t) {
      renames += 1;
      if (renames >= 2) throw Object.assign(new Error('rename broke'), { code: 'EIO' });
      return base.rename(f, t);
    },
    async write(p, buf, opts) {
      if (p === at('a.txt')) throw Object.assign(new Error('write broke'), { code: 'ENOSPC' });
      return base.write(p, buf, opts);
    },
  };
  const res = await run({ changes: [change('a.txt', 'a1', 'a2')], transport, dataDir, ui: createScriptedUi({ word: 'stage' }) });
  const { manifest } = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
  const [item] = manifest.items;
  assert.equal(item.error.code, 'target-removed');
  assert.match(item.error.tmp, /\.a\.txt\.ihadrop-tmp-/);
  assert.equal(item.error.mutationAttempted, true);
  assert.deepEqual(manifest.leftovers, [item.error.tmp]);
});

test('I8: serverMode is recorded at check and refreshed after a concurrent change', async () => {
  const dataDir = await tmp();
  const transport = createMemoryTransport({
    files: { [at('a.txt')]: 'a1', [at('b.txt')]: 'b1' }, modes: { [at('a.txt')]: 0o755, [at('b.txt')]: 0o600 },
  });
  const ui = createScriptedUi({ word: 'stage', concurrent: { 'b.txt': 'overwrite' } });
  const orig = ui.askConfirmWord.bind(ui);
  ui.askConfirmWord = async (arg) => {
    transport.files.set(at('b.txt'), Buffer.from('hotfix'));
    await transport.chmod(at('b.txt'), 0o640);
    return orig(arg);
  };
  const res = await run({ changes: [change('a.txt', 'a1', 'a2'), change('b.txt', 'b1', 'b2')], transport, dataDir, ui });
  assert.equal(res.status, 'done');
  const { manifest } = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
  const byPath = Object.fromEntries(manifest.items.map((i) => [i.path, i]));
  assert.equal(byPath['a.txt'].serverMode, 0o755);
  assert.equal(byPath['b.txt'].serverMode, 0o640);
  assert.equal(byPath['b.txt'].serverBefore, oid('hotfix'));
});

test('I8: delete of a 0755 file, then rollback re-creates it with 0755', async () => {
  const dataDir = await tmp();
  const transport = createMemoryTransport({ files: { [at('bin/run.sh')]: 'run' }, modes: { [at('bin/run.sh')]: 0o755 }, dirs: [WEBROOT] });
  const res = await run({
    changes: [change('bin/run.sh', 'run', null)], transport, dataDir, ui: createScriptedUi({ word: 'stage', confirmDeletes: true }),
  });
  assert.equal(res.status, 'done');
  assert.equal(transport.files.has(at('bin/run.sh')), false);
  const backup = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
  const rb = await runRollback({
    config: CONFIG, backup, ui: createScriptedUi({ word: 'stage' }), connect: async () => transport,
    signal: new AbortController().signal, dataDir, now: () => new Date(2026, 10, 15, 12, 5, 0), user: 'deploy',
  });
  assert.equal(rb.status, 'done');
  assert.equal(transport.files.get(at('bin/run.sh')).toString(), 'run');
  assert.equal((await transport.stat(at('bin/run.sh'))).mode, 0o755);
});

test('m6: an item aborted at the concurrent prompt is recorded as skipped (user-abort), not pending', async () => {
  const dataDir = await tmp();
  const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1', [at('b.txt')]: 'b1' } });
  const ui = createScriptedUi({ word: 'stage' }); // concurrent answer defaults to abort
  const orig = ui.askConfirmWord.bind(ui);
  ui.askConfirmWord = async (arg) => {
    transport.files.set(at('a.txt'), Buffer.from('hotfix'));
    return orig(arg);
  };
  const res = await run({ changes: [change('a.txt', 'a1', 'a2'), change('b.txt', 'b1', 'b2')], transport, dataDir, ui });
  assert.equal(res.status, 'aborted');
  const { manifest } = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
  const byPath = Object.fromEntries(manifest.items.map((i) => [i.path, i]));
  assert.equal(byPath['a.txt'].result, 'skipped');
  assert.equal(byPath['a.txt'].reason, 'user-abort');
  assert.equal(byPath['b.txt'].result, 'pending');
});

// --- I3 / I7 / m5 / m13 / I6 at engine level ---

const TARGET = { username: 'deploy', host: 'example.com', port: 22, webroot: WEBROOT, env: 'stage' };

test('I7: showCheck and askConfirmWord get the target of a deploy', async () => {
  const dataDir = await tmp();
  const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1' } });
  const ui = createScriptedUi({ word: 'stage' });
  await run({ changes: [change('a.txt', 'a1', 'a2')], transport, dataDir, ui });
  assert.deepEqual(ui.calls.find(([n]) => n === 'showCheck')[1].target, TARGET);
  assert.deepEqual(ui.calls.find(([n]) => n === 'askConfirmWord')[1].target, TARGET);
});

test('I3/m5: a partial rollback shows unrestorable files and its id before any decision and counts them in the plan', async () => {
  const dataDir = await tmp();
  const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1', [at('b.txt')]: 'b1' } });
  const res = await run({
    changes: [change('a.txt', 'a1', 'a2'), change('b.txt', 'b1', 'b2')], transport, dataDir, ui: createScriptedUi({ word: 'stage' }),
  });
  const backup = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
  await fs.rm(path.join(backup.dir, 'originals', 'b.txt'));
  const ui = createScriptedUi({ word: 'stage' });
  const rb = await runRollback({
    config: CONFIG, backup, ui, connect: async () => transport, signal: new AbortController().signal,
    dataDir, now: () => new Date(2026, 10, 15, 12, 5, 0), user: 'deploy',
  });
  assert.equal(rb.status, 'failed');
  const shown = ui.calls.find(([n]) => n === 'showCheck')[1];
  assert.deepEqual(shown.unrestorable, ['b.txt']);
  assert.equal(shown.kind, 'rollback');
  assert.equal(shown.rollbackOf, backup.id);
  assert.deepEqual(shown.target, TARGET);
  const confirm = ui.calls.find(([n]) => n === 'askConfirmWord')[1];
  assert.equal(confirm.plan.unrestorable, 1);
  assert.deepEqual(confirm.target, TARGET);
  // shown before the first decision
  const names = ui.calls.map(([n]) => n);
  assert.ok(names.indexOf('showCheck') < names.indexOf('askConfirmWord'));
});

test('m13: a local failure before the first server change fails cleanly: nothing changed, no backup id', async () => {
  const dataDir = await tmp();
  // the backups directory cannot be created: a file is in the way
  await fs.writeFile(path.join(dataDir, 'backups'), 'x');
  const transport = createMemoryTransport({ files: { [at('a.txt')]: 'a1' } });
  const res = await run({ changes: [change('a.txt', 'a1', 'a2')], transport, dataDir, ui: createScriptedUi({ word: 'stage' }) });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'local-failure-before-changes');
  assert.equal(typeof res.localError, 'string');
  assert.equal(res.backupId, undefined);
  assert.deepEqual(transport.ops, []);
});

test('a local failure while saving the backup leaves no half-made backup directory', async () => {
  const dataDir = await tmp();
  // `:` cannot be part of a backup path: saving the original fails after the directory was created
  const transport = createMemoryTransport({ files: { [at('a:b.txt')]: 'a1' } });
  const res = await run({ changes: [change('a:b.txt', 'a1', 'a2')], transport, dataDir, ui: createScriptedUi({ word: 'stage' }) });
  assert.equal(res.reason, 'local-failure-before-changes');
  assert.equal(transport.files.get(at('a:b.txt')).toString(), 'a1');
  assert.deepEqual(await fs.readdir(path.join(dataDir, 'backups', 'shop', 'stage')), []);
  assert.deepEqual(await listBackups({ dataDir, project: 'shop' }), []);
});

test('I6: a dead link mid-run ends failed with reason link-down; the rest stays pending in the record', async () => {
  const dataDir = await tmp();
  const transport = createMemoryTransport({
    files: { [at('a.txt')]: 'a1', [at('b.txt')]: 'b1', [at('c.txt')]: 'c1' },
    hooks: {
      beforeWrite: (p) => {
        if (p.includes('.b.txt.')) transport.dropLink();
      },
    },
  });
  const res = await run({
    changes: [change('a.txt', 'a1', 'a2'), change('b.txt', 'b1', 'b2'), change('c.txt', 'c1', 'c2')], transport, dataDir,
    ui: createScriptedUi({ word: 'stage' }), applyConcurrency: 1,
  });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'link-down');
  assert.deepEqual(res.apply.notAttempted, ['c.txt']);
  const { manifest } = await loadBackup({ dataDir, project: 'shop', ref: res.backupId });
  assert.deepEqual(manifest.items.map((i) => i.result), ['ok', 'error', 'pending']);
});
