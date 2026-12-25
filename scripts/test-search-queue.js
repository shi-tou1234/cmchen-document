'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');

test('连续导入不会饿死索引，重复路径合并，重启和清空取消等待任务', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fulltext = require('../src/fulltext');
  const service = require('../src/search-service');
  const calls = [];
  const idle = new EventEmitter();
  const done = () => idle.emit('idle');
  const old = process.env.PDFREADER_SEARCH_INLINE;
  t.after(() => {
    service.stop();
    service.off('idle', done);
    if (old === undefined) delete process.env.PDFREADER_SEARCH_INLINE;
    else process.env.PDFREADER_SEARCH_INLINE = old;
  });
  process.env.PDFREADER_SEARCH_INLINE = '1';
  for (const name of ['init', 'close', 'clear']) t.mock.method(fulltext, name, () => {});
  t.mock.method(fulltext, 'indexFile', (file, opts) => {
    calls.push([path.basename(file), opts.force]);
    return { ok: true };
  });
  service.on('idle', done);
  service.start('A');
  const finished = once(idle, 'idle');
  service.scheduleIndex('one.txt', { force: true });
  t.mock.timers.tick(200);
  service.scheduleIndex('one.txt');
  t.mock.timers.tick(200);
  service.scheduleIndex('two.txt');
  t.mock.timers.tick(99);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(calls[0], ['one.txt', true]);
  await finished;
  assert.deepEqual(calls[1], ['two.txt', false]);
  assert.equal(service.pendingCount(), 0);

  service.scheduleIndex('old.txt');
  service.restart('B');
  service.scheduleIndex('cleared.txt');
  await service.clear();
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(calls.length, 2);
  assert.equal(service.pendingCount(), 0);
});
