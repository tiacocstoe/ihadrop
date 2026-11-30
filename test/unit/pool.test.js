import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapLimit } from '../../src/engine/pool.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('mapLimit keeps the order and never exceeds the limit', async () => {
  let running = 0;
  let peak = 0;
  const out = await mapLimit([5, 1, 4, 2, 3, 0], 3, async (n, i) => {
    running += 1;
    peak = Math.max(peak, running);
    for (let k = 0; k < n; k += 1) await tick();
    running -= 1;
    return `${i}:${n}`;
  });
  assert.deepEqual(out, ['0:5', '1:1', '2:4', '3:2', '4:3', '5:0']);
  assert.equal(peak, 3);
});

test('mapLimit: empty input, limit above the item count', async () => {
  assert.deepEqual(await mapLimit([], 8, async () => 1), []);
  assert.deepEqual(await mapLimit([1, 2], 8, async (n) => n * 2), [2, 4]);
});

test('mapLimit shouldStop: nothing new starts, running calls finish, unstarted results stay undefined', async () => {
  let stop = false;
  let finished = 0;
  const started = [];
  const out = await mapLimit([0, 1, 2, 3, 4, 5], 2, async (n) => {
    started.push(n);
    await tick();
    if (n === 1) stop = true;
    await tick();
    finished += 1;
    return n * 10;
  }, { shouldStop: () => stop });
  assert.deepEqual(started, [0, 1]);
  assert.equal(finished, 2);
  assert.deepEqual([...out], [0, 10, undefined, undefined, undefined, undefined]);
});

test('mapLimit throws the first error, starts nothing new and waits for running calls', async () => {
  const started = [];
  let finished = 0;
  await assert.rejects(mapLimit([0, 1, 2, 3, 4, 5], 2, async (n) => {
    started.push(n);
    await tick();
    if (n === 1) throw new Error('boom');
    await tick();
    finished += 1;
    return n;
  }), /boom/);
  assert.deepEqual(started, [0, 1]);
  assert.equal(finished, 1); // the call running next to the failing one was awaited
});
