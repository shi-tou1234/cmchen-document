'use strict';

const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const net = require('node:net');
const { availableParallelism } = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { translateEnglish } = require('./translation');

let startup;
let child;

function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function start(executable, root) {
  await fs.access(executable);
  await fs.mkdir(root, { recursive: true });
  const port = await availablePort();
  const token = randomBytes(24).toString('hex');
  const base = 'http://127.0.0.1:' + port;
  const bundled = path.join(path.dirname(executable), 'models');
  const records = path.join(path.dirname(executable), 'records.json');
  const offline = await fs.copyFile(records, path.join(root, 'records.json'), constants.COPYFILE_EXCL)
    .then(() => true, (error) => error.code === 'EEXIST') &&
    await fs.access(path.join(bundled, 'en_zh-Hans')).then(() => true, () => false);
  const processHandle = child = spawn(executable, [
    '--host', '127.0.0.1', '--port', String(port), '--no-ui', '--no-check-update',
    '--workers-per-language', availableParallelism() >= 4 ? '2' : '1',
    '--worker-idle-timeout', '600', '--config-dir', root,
    '--model-dir', offline ? bundled : path.join(root, 'models'),
    ...(offline ? ['--offline'] : []),
  ], {
    windowsHide: true, stdio: 'ignore', cwd: root,
    env: { ...process.env, MT_API_TOKEN: token, MT_CHECK_UPDATE: 'false' },
  });
  const closed = () => { if (child === processHandle) { child = null; startup = null; } };
  processHandle.once('error', closed);
  processHandle.once('exit', closed);
  for (let i = 0; i < 60 && child === processHandle; i++) {
    try {
      const response = await fetch(base + '/version', { signal: AbortSignal.timeout(250), redirect: 'error' });
      if (response.ok) return { url: base + '/deepl', token };
    } catch (_) {}
    await delay(100);
  }
  processHandle.kill();
  throw new Error('本机 MTranServer 启动失败');
}

function getEndpoint({ executable, root }) {
  return startup ||= start(executable, path.join(root, 'mtran')).catch((error) => {
    startup = null;
    throw error;
  });
}

async function translate(texts, options, signal) {
  const external = await translateEnglish(texts, { signal, timeout: 180 });
  if (external.translations || signal.aborted) return external;
  try {
    const endpoint = await getEndpoint(options);
    signal.throwIfAborted();
    return translateEnglish(texts, { ...endpoint, signal, timeout: 120_000 });
  } catch (_) {
    return external;
  }
}

exports.translate = translate;
exports.warm = async (options) => {
  const endpoint = await getEndpoint(options);
  await translateEnglish(['General description.'], { ...endpoint, timeout: 10000 });
};
exports.stop = () => child?.kill();
