'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MAX_PNG_BYTES = 28 * 1024 * 1024;
const MAX_RESULT_BYTES = 4 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
let script;
let busy = false;

function fail(reason) { return { ok: false, reason }; }

async function recognizePng(bytes) {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return fail('unavailable');
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 33 || bytes.byteLength > MAX_PNG_BYTES) return fail('invalid-image');
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE) || png.toString('ascii', 12, 16) !== 'IHDR') return fail('invalid-image');
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  if (!w || !h || w > 3200 || h > 3200 || w * h > 6_100_000) return fail('image-too-large');
  if (busy) return fail('busy');
  busy = true;

  try {
    script ||= Buffer.from(fs.readFileSync(path.join(__dirname, 'windows-ocr.ps1'), 'utf8'), 'utf16le').toString('base64');
    const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return await new Promise((resolve) => {
      const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', script],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      const output = [];
      let size = 0;
      let stopped;
      const timer = setTimeout(() => {
        stopped = 'timeout';
        child.kill();
      }, 20000);
      child.once('error', () => {
        clearTimeout(timer);
        resolve(fail('unavailable'));
      });
      child.stdout.on('data', (chunk) => {
        if (stopped) return;
        size += chunk.length;
        if (size > MAX_RESULT_BYTES) {
          stopped = 'result-too-large';
          child.kill();
        } else {
          output.push(chunk);
        }
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (stopped || code !== 0) return resolve(fail(stopped || 'unavailable'));
        try { resolve(JSON.parse(Buffer.concat(output).toString('utf8'))); }
        catch (_) { resolve(fail('unavailable')); }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(png);
    });
  } catch (_) {
    return fail('unavailable');
  } finally {
    busy = false;
  }
}

module.exports = { recognizePng };
