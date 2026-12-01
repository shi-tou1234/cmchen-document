'use strict';

const { Worker, isMainThread, parentPort } = require('node:worker_threads');
const { readDocument } = require('./docconvert');

if (!isMainThread) {
  let queue = Promise.resolve();
  parentPort.on('message', ({ id, filePath, options }) => {
    queue = queue.then(async () => {
      try {
        parentPort.postMessage({ id, document: await readDocument(filePath, options) });
      } catch (error) {
        parentPort.postMessage({ id, error: error.message || String(error) });
      }
    });
  });
  parentPort.postMessage({ ready: true });
} else {
  let worker = null;
  let nextId = 0;
  let inline = false;
  const pending = new Map();

  function start() {
    const current = new Worker(__filename);
    let ready = false;
    function onFailure(error) {
      if (worker !== current) return;
      worker = null;
      if (!ready) inline = true;
      for (const { filePath, options, resolve, reject } of pending.values()) {
        if (ready) reject(error);
        else readDocument(filePath, options).then(resolve, reject);
      }
      pending.clear();
    }
    current.on('error', onFailure);
    current.on('exit', (code) => onFailure(new Error('文档转换进程已退出（' + code + '）')));
    current.on('message', (message) => {
      if (message.ready) { ready = true; return; }
      const job = pending.get(message.id);
      if (!job) return;
      pending.delete(message.id);
      if (message.error) job.reject(new Error(message.error));
      else job.resolve(message.document);
      if (!pending.size) current.unref();
    });
    return current;
  }

  function open(filePath, options) {
    if (inline) return readDocument(filePath, options);
    try {
      if (!worker) worker = start();
    } catch (_) {
      inline = true;
      return readDocument(filePath, options);
    }
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { filePath, options, resolve, reject });
      worker.ref();
      try {
        worker.postMessage({ id, filePath, options });
      } catch (error) {
        pending.delete(id);
        if (!pending.size) worker.unref();
        reject(error);
      }
    });
  }

  function stop() {
    const current = worker;
    worker = null;
    for (const job of pending.values()) job.reject(new Error('应用正在退出'));
    pending.clear();
    if (current) current.terminate();
  }

  module.exports = { open, stop };
}
