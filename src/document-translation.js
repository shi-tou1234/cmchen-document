'use strict';

const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { zstdDecompressSync } = require('node:zlib');
const { createInterface } = require('node:readline');
const JSZip = require('jszip');
const { atomicWrite } = require('./atomic-file');
const { readTranslationAlignment } = require('./translation-alignment');

const uvWheel = 'https://files.pythonhosted.org/packages/08/a0/ab5b1850197bf407d095361b214352e40805441791fed35b891621cb1562/uv-0.9.17-py3-none-win_amd64.whl';
const uvHash = '22fcc26755abebdf366becc529b2872a831ce8bb14b36b6a80d443a1d7f84d3b';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const active = new Map();
let queue = Promise.resolve();
let worker = null;
let textWorker = null;

async function fileHash(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

async function prepareUv(root) {
  const executable = path.join(root, 'uv-0.9.17.exe');
  try { await fs.access(executable); return executable; } catch (_) {}
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('自动安装翻译组件目前支持 Windows x64。');
  const response = await fetch(uvWheel, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error('下载翻译组件失败（HTTP ' + response.status + '）。');
  const wheel = Buffer.from(await response.arrayBuffer());
  if (hash(wheel) !== uvHash) throw new Error('翻译组件的校验值不匹配，请重试。');
  const archive = await JSZip.loadAsync(wheel);
  const entry = archive.file('uv-0.9.17.data/scripts/uv.exe');
  if (!entry) throw new Error('下载的翻译组件缺少启动文件。');
  atomicWrite(executable, await entry.async('nodebuffer'));
  return executable;
}

function spawnWorker(executable, script, args, cwd, root, pipeInput) {
  return spawn(executable, ['run', '--no-project', '--managed-python', '--script', script,
    ...args, path.join(root, 'models')], {
    cwd, windowsHide: true,
    env: { ...process.env, UV_CACHE_DIR: path.join(root, 'uv-cache'),
      UV_PYTHON_INSTALL_DIR: path.join(root, 'python'), PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' },
    stdio: [pipeInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
}

function runWorker(executable, script, args, cwd, root, status, input) {
  return new Promise((resolve, reject) => {
    let diagnostics = '';
    let result;
    const child = spawnWorker(executable, script, args, cwd, root, !!input);
    worker = child;
    if (input) {
      child.stdin.on('error', () => {});
      child.stdin.end(input, 'utf8');
    }
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (line === 'MODEL') status('model');
      if (line === 'LAYOUT') status('layout');
      if (line === 'PREVIEW') status('preview');
      if (line.startsWith('PROGRESS ')) {
        try { status('progress', { progress: JSON.parse(line.slice(9)) }); } catch (_) {}
      }
      if (line.startsWith('RESULT ')) {
        try { result = JSON.parse(line.slice(7)); } catch (_) {}
      }
    });
    child.stderr.on('data', (chunk) => { diagnostics = (diagnostics + chunk).slice(-6000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (worker === child) worker = null;
      if (code === 0) return resolve(result);
      console.error('[document translation]', diagnostics);
      if (diagnostics.includes('ScannedPDFError')) {
        return reject(new Error('此扫描 PDF 没有足够的文字层。可以先识别页面文字，再使用划词翻译。'));
      }
      reject(new Error('生成译文失败。首次使用需要联网下载翻译组件；请检查网络后重试。'));
    });
  });
}

const boxArray = (box) => box && [box.x, box.y, box.x2, box.y2];

async function collectAlignment(job) {
  const pages = [];
  const capture = path.join(job, 'capture');
  const files = (await fs.readdir(capture, { recursive: true }))
    .filter((file) => path.basename(file) === 'typesetting.json.zst').sort();
  for (const file of files) {
    const data = JSON.parse(zstdDecompressSync(await fs.readFile(path.join(capture, file))));
    for (const page of data.pages) {
      pages[page.page_number] = page.paragraphs.map((paragraph) => {
        const source = boxArray(paragraph.source_bounding_box || paragraph.bounding_box);
        let target;
        for (const record of paragraph.content || []) {
          const b = boxArray(record.RenderedCharacter?.value?.bounding_box);
          if (!b) continue;
          target = target
            ? [Math.min(target[0], b[0]), Math.min(target[1], b[1]), Math.max(target[2], b[2]), Math.max(target[3], b[3])]
            : b;
        }
        return [source, target || boxArray(paragraph.bounding_box)];
      });
    }
  }
  return pages;
}

async function existingTranslation(source, directory) {
  for (const name of await fs.readdir(directory).catch(() => [])) {
    if (!name.endsWith('.pdf')) continue;
    const file = path.join(directory, name);
    const bytes = await fs.readFile(file).catch(() => null);
    if (await readTranslationAlignment(source, file, bytes)) return file;
  }
  return null;
}

async function publishTranslation(job, target, sourceHash, priority = 0) {
  const bytes = await fs.readFile(path.join(job, 'translated.pdf'));
  const pages = await collectAlignment(job);
  if (priority ? !pages[priority - 1]?.length : !pages.some((page) => page?.length)) {
    throw new Error('没有找到可翻译的文字段落。');
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  atomicWrite(target, bytes);
  atomicWrite(target + '.alignment.json', JSON.stringify({
    version: 1, sourceSha256: sourceHash, translationSha256: hash(bytes), pages,
  }));
}

async function generate(source, sourceHash, root, target, script, status, priority) {
  await fs.mkdir(root, { recursive: true });
  status('setup');
  const executable = await prepareUv(root);
  const job = await fs.mkdtemp(path.join(root, 'run-'));
  let preview = Promise.resolve();
  try {
    await runWorker(executable, script, [source, job, String(priority)], job, root, (stage) => {
      if (stage !== 'preview') { status(stage); return; }
      const previewPath = path.join(root, 'previews', sourceHash, 'page-' + priority + '.pdf');
      preview = publishTranslation(path.join(job, 'preview'), previewPath, sourceHash, priority)
        .then(() => status('preview', { path: previewPath, page: priority }))
        .catch((error) => console.error('[translation preview]', error.message));
    });
    if (await fileHash(source) !== sourceHash) throw new Error('翻译期间原文件发生了变化，请重新翻译。');
    await publishTranslation(job, target, sourceHash);
    return target;
  } finally {
    await preview;
    await fs.rm(job, { recursive: true, force: true }).catch(() => {});
  }
}

async function openOrTranslate(source, { root, reviewed, script, status = () => {}, page }) {
  if (typeof source !== 'string' || !path.isAbsolute(source) || path.extname(source).toLowerCase() !== '.pdf') {
    throw new Error('请先打开磁盘上的 PDF。');
  }
  const ready = await existingTranslation(source, reviewed);
  if (ready) return ready;
  const sourceHash = await fileHash(source).catch(() => { throw new Error('无法读取原 PDF 文件。'); });
  const directory = path.join(root, 'layout-v1', sourceHash);
  const cached = await existingTranslation(source, directory);
  if (cached) return cached;
  const pending = active.get(sourceHash);
  if (pending) {
    pending.listeners.add(status);
    if (pending.preview) status('preview', pending.preview);
    return pending.result;
  }
  const target = path.join(directory, path.basename(source, path.extname(source)) + '（中文）.pdf');
  const priority = Number.isInteger(page) && page > 0 ? page : 0;
  const task = { listeners: new Set([status]), preview: null };
  const broadcast = (stage, details) => {
    if (stage === 'preview') task.preview = details;
    for (const notify of task.listeners) notify(stage, details);
  };
  task.result = queue.then(() => generate(source, sourceHash, root, target, script, broadcast, priority));
  queue = task.result.catch(() => {});
  active.set(sourceHash, task);
  try { return await task.result; } finally { active.delete(sourceHash); }
}

function stopTranslation() {
  worker?.kill();
  textWorker?.child?.stdin.end();
}

async function findTranslation(source, { root, reviewed }) {
  if (typeof source !== 'string' || !path.isAbsolute(source) || path.extname(source).toLowerCase() !== '.pdf') return null;
  const ready = await existingTranslation(source, reviewed);
  if (ready) return ready;
  const sourceHash = await fileHash(source);
  return existingTranslation(source, path.join(root, 'layout-v1', sourceHash));
}

function startTextWorker(root, script) {
  const state = { requests: new Map(), id: 0, ready: null, child: null };
  state.ready = (async () => {
    await fs.mkdir(root, { recursive: true });
    const executable = await prepareUv(root);
    const child = state.child = spawnWorker(executable, script, ['--stream'], root, root, true);
    let diagnostics = '';
    const closed = () => {
      if (textWorker === state) textWorker = null;
      if (diagnostics && state.requests.size) console.error('[reading translation]', diagnostics);
      for (const { reject } of state.requests.values()) reject(new Error('本机译文引擎启动失败，请检查网络后重试。'));
      state.requests.clear();
    };
    child.on('error', closed);
    child.on('close', closed);
    child.stdin.on('error', closed);
    child.stderr.on('data', (chunk) => { diagnostics = (diagnostics + chunk).slice(-4000); });
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (!line.startsWith('RESULT ')) return;
      let reply;
      try { reply = JSON.parse(line.slice(7)); } catch (_) { return; }
      const request = state.requests.get(reply.id);
      if (!request) return;
      state.requests.delete(reply.id);
      if (reply.error) request.reject(new Error('本机翻译失败，请重试。'));
      else request.resolve(reply);
    });
  })().catch((error) => {
    if (textWorker === state) textWorker = null;
    throw error;
  });
  return state;
}

async function translateTexts(texts, { root, script }) {
  const state = textWorker ||= startTextWorker(root, script);
  await state.ready;
  const id = ++state.id;
  return new Promise((resolve, reject) => {
    state.requests.set(id, { resolve, reject });
    state.child.stdin.write(JSON.stringify({ id, texts }) + '\n', (error) => {
      if (!error) return;
      state.requests.delete(id);
      reject(new Error('本机译文引擎已关闭，请重试。'));
    });
  });
}

module.exports = { openOrTranslate, findTranslation, translateTexts, stopTranslation };
