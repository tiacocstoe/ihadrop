import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { passwordFromCommand, runPasswordCommand } from '../../src/transport/password-command.js';
import { createScriptedUi } from '../helpers/scripted-ui.js';
import en from '../../src/i18n/en.js';

const node = process.execPath;
const js = (code) => [node, '-e', code];

test('first line of stdout, \\r stripped, spaces kept', async () => {
  assert.deepEqual(
    await runPasswordCommand(js("process.stdout.write(' a b \\r\\nnote\\n')")),
    { ok: true, password: ' a b ' },
  );
});

test('no trailing newline', async () => {
  assert.deepEqual(await runPasswordCommand(js("process.stdout.write('secret')")), { ok: true, password: 'secret' });
});

test('empty first line is reason empty', async () => {
  assert.deepEqual(await runPasswordCommand(js("process.stdout.write('\\nsecret\\n')")), { ok: false, reason: 'empty' });
  assert.deepEqual(await runPasswordCommand(js('')), { ok: false, reason: 'empty' });
});

test('non-zero exit is reason exit with the code', async () => {
  assert.deepEqual(
    await runPasswordCommand(js("process.stdout.write('secret'); process.exit(3)")),
    { ok: false, reason: 'exit', code: 3 },
  );
});

test('missing program is reason missing', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ihadrop-pw-'));
  assert.deepEqual(await runPasswordCommand([path.join(dir, 'no-such-program')]), { ok: false, reason: 'missing' });
});

test('stdout over 64 KiB is reason error', async () => {
  const res = await runPasswordCommand(js("process.stdout.write('x'.repeat(70000))"));
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'error');
  assert.equal(typeof res.detail, 'string');
  assert.ok(!res.detail.includes('xxx'));
});

test('a grandchild holding stdout does not block', async () => {
  const code = [
    "const { spawn } = require('node:child_process');",
    "const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'inherit', detached: true });",
    'c.unref();',
    "process.stdout.write('pw\\n');",
  ].join(' ');
  const start = Date.now();
  assert.deepEqual(await runPasswordCommand(js(code)), { ok: true, password: 'pw' });
  assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
});

test('abort kills the command and throws aborted', async () => {
  const ac = new AbortController();
  const start = Date.now();
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(runPasswordCommand(js('setTimeout(() => {}, 10000)'), { signal: ac.signal }), { code: 'aborted' });
  assert.ok(Date.now() - start < 2000);
});

test('abort after the command exited (during the grace wait) still throws aborted', async () => {
  const code = [
    "const { spawn } = require('node:child_process');",
    "const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'inherit', detached: true });",
    'c.unref();',
    "process.stdout.write('pw\\n');",
  ].join(' ');
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 400);
  await assert.rejects(runPasswordCommand(js(code), { signal: ac.signal, graceMs: 3000 }), { code: 'aborted' });
});

test('a command ended by Ctrl+C (SIGINT or exit 130) aborts the run, no failure notice', async () => {
  // Ctrl+C reaches the command too; its exit may be seen before ihadrop's own SIGINT handler runs.
  for (const code of ["process.kill(process.pid, 'SIGINT'); setTimeout(() => {}, 5000)", 'process.exit(130)']) {
    const ui = createScriptedUi();
    await assert.rejects(passwordFromCommand({ argv: js(code), target: 'deploy@example.com', ui }), { code: 'aborted' }, code);
    assert.deepEqual(ui.calls, []);
  }
});

test('stdout over the limit from a command that ignores SIGTERM does not hang', async () => {
  const start = Date.now();
  const res = await runPasswordCommand(js(
    "process.on('SIGTERM', () => {}); process.stdout.write('x'.repeat(70000)); setInterval(() => {}, 1000)",
  ));
  assert.equal(res.reason, 'error');
  assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
});

test('passwordFromCommand: notices carry argv[0] and code, never the output', async () => {
  const ui = createScriptedUi();
  const pw = await passwordFromCommand({
    argv: js("process.stdout.write('secret'); process.exit(3)"), target: 'deploy@example.com', ui,
  });
  assert.equal(pw, null);
  assert.deepEqual(ui.calls, [['notice', { code: 'password-command-exit', params: { command: node, code: 3 } }]]);

  const ok = createScriptedUi();
  const got = await passwordFromCommand({ argv: js("process.stdout.write('secret\\n')"), target: 'deploy@example.com', ui: ok });
  assert.equal(got, 'secret');
  assert.deepEqual(ok.calls, [['notice', { code: 'password-command-used', params: { target: 'deploy@example.com' } }]]);
  assert.ok(!JSON.stringify([ui.calls, ok.calls]).includes('secret'));
});

test('passwordFromCommand: missing program -> password-command-missing, null', async () => {
  const ui = createScriptedUi();
  const argv = ['/nonexistent/ihadrop-pw'];
  assert.equal(await passwordFromCommand({ argv, target: 'deploy@example.com', ui }), null);
  assert.deepEqual(ui.calls, [['notice', { code: 'password-command-missing', params: { command: argv[0] } }]]);
});

test('i18n: every password-command notice exists', () => {
  for (const code of ['used', 'exit', 'missing', 'empty', 'error', 'rejected']) {
    assert.equal(typeof en[`notice.password-command-${code}`], 'string', code);
  }
});
