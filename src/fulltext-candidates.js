'use strict';

const fs = require('node:fs');
const path = require('node:path');

const INDEX_FILE = /^[a-f0-9]{24}\.json$/;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN = new RegExp(CJK.source + '+', 'gu');
const VERSION = 2;

function shortKey(chars) {
  return 'c' + chars.map((char) => char.codePointAt(0).toString(16)).join('x');
}

function shortTerms(text) {
  const keys = new Set();
  for (const [run] of text.matchAll(CJK_RUN)) {
    let previous = null;
    for (const char of run) {
      keys.add(shortKey([char]));
      if (previous) keys.add(shortKey([previous, char]));
      previous = char;
    }
  }
  return [...keys].join(' ');
}

class Candidates {
  constructor(dir, readEntry, fold) {
    const { DatabaseSync } = require('node:sqlite');
    this.dir = dir;
    this.readEntry = readEntry;
    this.fold = fold;
    this.stale = true;
    this.watcher = null;
    this.db = new DatabaseSync(path.join(dir, 'candidates.sqlite'));
    try {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
      const version = this.db.prepare('PRAGMA user_version').get().user_version;
      if (version !== VERSION) {
        this.transaction(() => this.db.exec(
          'DROP TABLE IF EXISTS body_fts; DROP TABLE IF EXISTS cjk_fts; ' +
          'DROP TABLE IF EXISTS pages; DROP TABLE IF EXISTS files; ' +
          'CREATE TABLE files(name TEXT PRIMARY KEY, stamp TEXT, bytes INTEGER, indexed INTEGER, failed INTEGER, page_count INTEGER, chars INTEGER); ' +
          'CREATE TABLE pages(id INTEGER PRIMARY KEY, file TEXT REFERENCES files(name) ON DELETE CASCADE, page INTEGER); ' +
          'CREATE INDEX pages_file ON pages(file); ' +
          "CREATE VIRTUAL TABLE body_fts USING fts5(text, content='', contentless_delete=1, detail=none, tokenize='trigram case_sensitive 1'); " +
          "CREATE VIRTUAL TABLE cjk_fts USING fts5(text, content='', contentless_delete=1, detail=none, tokenize='ascii'); " +
          'PRAGMA user_version=' + VERSION
        ));
      }
      this.removeBody = this.db.prepare('DELETE FROM body_fts WHERE rowid IN (SELECT id FROM pages WHERE file=?)');
      this.removeCjk = this.db.prepare('DELETE FROM cjk_fts WHERE rowid IN (SELECT id FROM pages WHERE file=?)');
      this.removeFile = this.db.prepare('DELETE FROM files WHERE name=?');
      this.insertFile = this.db.prepare('INSERT INTO files VALUES (?,?,?,?,?,?,?)');
      this.insertPage = this.db.prepare('INSERT INTO pages(file,page) VALUES (?,?)');
      this.insertBody = this.db.prepare('INSERT INTO body_fts(rowid,text) VALUES (?,?)');
      this.insertCjk = this.db.prepare('INSERT INTO cjk_fts(rowid,text) VALUES (?,?)');
      this.bodyMatch = this.db.prepare('SELECT file,page FROM body_fts JOIN pages ON pages.id=body_fts.rowid WHERE body_fts MATCH ?');
      this.cjkMatch = this.db.prepare('SELECT file,page FROM cjk_fts JOIN pages ON pages.id=cjk_fts.rowid WHERE cjk_fts MATCH ?');
      this.summarize = this.db.prepare(
        'SELECT coalesce(sum(indexed),0) AS indexed, coalesce(sum(failed),0) AS failed, ' +
        'coalesce(sum(page_count),0) AS pages, coalesce(sum(chars),0) AS chars, coalesce(sum(bytes),0) AS bytes FROM files'
      );
      try {
        this.watcher = fs.watch(dir, { persistent: false }, (_event, name) => {
          if (!name || INDEX_FILE.test(name)) this.invalidate();
        });
        this.watcher.on('error', () => {
          this.watcher?.close();
          this.watcher = null;
          this.invalidate();
        });
      } catch (_) { /* Without a watcher, refresh the catalog before each query. */ }
    } catch (err) {
      this.close();
      throw err;
    }
  }

  close() {
    this.watcher?.close();
    this.db.close();
  }

  invalidate() { this.stale = true; }

  transaction(change) {
    this.db.exec('BEGIN');
    try {
      change();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  erase(name) {
    this.removeBody.run(name);
    this.removeCjk.run(name);
    this.removeFile.run(name);
  }

  refresh() {
    const files = fs.readdirSync(this.dir).filter((name) => INDEX_FILE.test(name));
    if (!this.stale && this.watcher && this.files?.length === files.length &&
        files.every((name, index) => name === this.files[index])) return;
    const known = new Map(this.db.prepare('SELECT name,stamp FROM files').all().map((row) => [row.name, row.stamp]));
    const changes = [];
    for (const name of files) {
      const file = path.join(this.dir, name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      const stamp = stat.size + ':' + stat.mtimeMs + ':' + stat.ctimeMs;
      if (known.get(name) !== stamp) changes.push({ name, file, stamp, bytes: stat.size, exists: known.has(name) });
      known.delete(name);
    }
    if (known.size || changes.length) this.transaction(() => {
      for (const name of known.keys()) this.erase(name);
      for (const { name, file, stamp, bytes, exists } of changes) {
        if (exists) this.erase(name);
        const entry = this.readEntry(file);
        const indexed = !!entry && !entry.error;
        this.insertFile.run(name, stamp, bytes, +indexed, +(!!entry?.error),
          indexed ? entry.pages.length : 0, indexed ? Number(entry.chars) || 0 : 0);
        if (!indexed) continue;
        for (const page of entry.pages) {
          const text = this.fold(page.text);
          if (!text) continue;
          const { lastInsertRowid: id } = this.insertPage.run(name, Number(page.page) || 0);
          this.insertBody.run(id, text.replaceAll('\0', ' '));
          const cjk = shortTerms(text);
          if (cjk) this.insertCjk.run(id, cjk);
        }
      }
    });
    this.files = files;
    this.stale = false;
  }

  find(tokens) {
    const queries = new Map();
    for (const { t } of tokens) {
      if (queries.has(t)) continue;
      const chars = [...t];
      if (chars.length >= 3 && !t.includes('\0')) {
        // FTS 只需要筛页。用三字组合召回候选，精确子串仍由原查询逻辑验证。
        const terms = new Set();
        for (let i = 0; i + 2 < chars.length && terms.size < 12; i++) {
          terms.add(chars.slice(i, i + 3).join(''));
        }
        const expression = [...terms].map((term) => '"' + term.replaceAll('"', '""') + '"').join(' AND ');
        queries.set(t, [this.bodyMatch, expression]);
      } else if (chars.length && chars.every((char) => CJK.test(char))) {
        queries.set(t, [this.cjkMatch, shortKey(chars)]);
      } else return null; // Unindexed arbitrary short substrings use the exact scanning path.
    }
    this.refresh();
    const matches = new Map();
    for (const [statement, term] of queries.values()) {
      for (const { file, page } of statement.iterate(term)) {
        if (!matches.has(file)) matches.set(file, new Set());
        if (this.files.length >= 200 && matches.size > this.files.length * 0.55) return null;
        matches.get(file).add(page);
      }
    }
    return matches;
  }

  stats() {
    this.refresh();
    return this.summarize.get();
  }
}

module.exports = { Candidates, INDEX_FILE };
