'use strict';
// Apps Rust et Go : projet reconnu (Cargo.toml, go.mod), compilé (cargo build --release, go build),
// lancé et port détecté (/proc) sans rien régler. Ignoré pour un langage absent de la machine.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { spawnSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-lang-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
const { Manager } = require('../src/manager');
const tc = require('../src/toolchains');
const get = (port) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: '/' }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res(b)); }).on('error', rej));
const wait = async (fn, ms = 60000) => { const t = Date.now(); for (;;) { try { const r = await fn(); if (r) return r; } catch (_) { /* pas encore */ } if (Date.now() - t > ms) throw new Error('délai dépassé'); await new Promise((r) => setTimeout(r, 300)); } };

const projects = {
  rust: { bin: 'cargo', port: 18731, files: {
    'Cargo.toml': '[package]\nname = "bonjour-rust"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n',
    'src/main.rs': `use std::io::{Read, Write};
fn main() {
    let port = std::env::var("PORT").unwrap_or("8000".into());
    let l = std::net::TcpListener::bind(format!("127.0.0.1:{}", port)).unwrap();
    for s in l.incoming() { let mut s = s.unwrap(); let mut b = [0u8; 1024]; let _ = s.read(&mut b);
        let _ = s.write_all(b"HTTP/1.1 200 OK\\r\\nContent-Length: 12\\r\\nConnection: close\\r\\n\\r\\nbonjour rust"); }
}
` } },
  go: { bin: 'go', port: 18732, files: {
    'go.mod': 'module bonjour\n\ngo 1.21\n',
    'main.go': 'package main\nimport ("net/http";"os")\nfunc main(){ http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request){ w.Write([]byte("bonjour go")) }); http.ListenAndServe("127.0.0.1:"+os.Getenv("PORT"), nil) }\n',
  } },
};

(async () => {
  const m = new Manager();
  try {
    for (const [lang, p] of Object.entries(projects)) {
      if (spawnSync('sh', ['-c', `command -v ${p.bin}`]).status !== 0) { console.log(`↷ ${lang} ignoré (${p.bin} absent)`); continue; }
      const dir = path.join(tmp, lang);
      for (const [f, c] of Object.entries(p.files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); }
      assert.strictEqual(tc.detect(dir), lang);
      await m.add({ name: lang, dir, port: p.port, start: true });
      const v = m.view(lang);
      assert.strictEqual(v.lang, lang);
      assert.match(v.build, lang === 'rust' ? /cargo build --release/ : /go build/);
      assert.strictEqual(await wait(() => get(p.port)), `bonjour ${lang}`);
      await wait(() => { m.sampleStats(); return m.view(lang).ports.some((x) => x.port === p.port); }, 15000);
      console.log(`✔ ${lang} : reconnu, compilé, lancé, port ${p.port} détecté`);
      await m.stop(lang);
    }
  } finally { await m.shutdown(); }
})().catch((e) => { console.error(e); for (const l of Object.keys(projects)) { try { console.error(fs.readFileSync(path.join(process.env.DROIDNODE_HOME, 'logs', `${l}.log`), 'utf8').slice(-1500)); } catch (_) {} } process.exit(1); });
