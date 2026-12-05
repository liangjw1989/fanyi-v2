/* local-docx-e2e.js — 在 Node 里跑"Word（版式最完整）"整条链路，用来验收段落顺序与中文覆盖率
 *
 * 用法：
 *   node test/tools/local-docx-e2e.js <PDF> [页数] [引擎]
 *     PDF   必填，例如桌面上那份无精症原文
 *     页数  默认 2
 *     引擎  tencent | baidu | deepseek（默认 deepseek）
 *
 * 做的事（与浏览器里 app/index.html 的 docx 分支完全一致）：
 *   extractPDF → translateIR（真实调用云函数）→ renderDocx（同一个 vendor/docx.umd.js）
 *   → 写出 <原文件名>-灵译-中文-e2e.docx 到 test/out/
 * 然后统计：中文字符占比、残留标记、段落顺序（前 14 段）、是否还有"右栏→左栏"回跳。
 *
 * 为什么要这个工具：用户抱怨"Word 排版不是原来的排版"，仅靠单元测试看不出
 * 段落顺序是否被左右栏交错打断，必须拿真实 PDF 跑一遍并打印顺序。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..', '..');
const DL = path.join(ROOT, '.dl');
const OUTDIR = path.join(ROOT, 'test', 'out');
const file = process.argv[2];
const maxPages = parseInt(process.argv[3] || '2', 10);
const engine = process.argv[4] || 'deepseek';
const API = process.env.LINGYI_API || 'https://1430386389-cd8v5r6ng0.ap-beijing.tencentscf.com';

if (!file) {
  console.log('用法: node test/tools/local-docx-e2e.js <PDF> [页数] [引擎]');
  process.exit(1);
}
if (!fs.existsSync(path.join(DL, 'pdf-node.js'))) {
  console.log('缺少 .dl/pdf-node.js（Node 版 pdf.js）');
  process.exit(1);
}

const pdfjs = require(path.join(DL, 'pdf-node.js'));
pdfjs.GlobalWorkerOptions.workerSrc = path.join(DL, 'pdf-node.worker.js');

/* ---------- 沙箱 ---------- */
const sb = {
  console, setTimeout, clearTimeout, Promise, JSON, Math, Date, Object, Array, String, Number,
  RegExp, Error, isFinite, parseInt, parseFloat, Uint8Array, ArrayBuffer, DataView,
  TextEncoder, TextDecoder, Map, Set, fetch, URL,
  Blob: function (p, o) { this.parts = p; this.type = (o || {}).type; }
};
sb.globalThis = sb; sb.window = sb; sb.self = sb;
sb.document = {
  createElement: () => ({ style: {}, textContent: '', innerHTML: '' }),
  createElementNS: () => ({ style: {} })
};
sb.Buffer = Buffer; sb.process = process; sb.setImmediate = setImmediate;
sb.localStorage = {
  _d: {}, getItem(k) { return this._d[k] == null ? null : this._d[k]; },
  setItem(k, v) { this._d[k] = String(v); }, removeItem(k) { delete this._d[k]; }
};
sb.crypto = {
  getRandomValues: a => { for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256); return a; },
  randomUUID: () => 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  })
};
const ctx = vm.createContext(sb);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'vendor', 'docx.umd.js'), 'utf8'), ctx, { filename: 'docx.umd.js' });
const D = sb.docx || sb.window.docx;
const realToBlob = D.Packer.toBlob;
D.Packer.toBlob = function (doc) {
  return D.Packer.toBuffer(doc).then(buf => ({ _buf: buf, size: buf.length }));
};

for (const m of ['core.js', 'layout.js', 'pdf-extract.js', 'render-docx.js', 'glossary.js', 'tm.js', 'translate.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', m), 'utf8'), ctx, { filename: m });
}
const px = sb.LingyiPdfExtract, tr = sb.LingyiTranslate, rd = sb.LingyiRenderDocx, core = sb.LingyiCore;

function unzipEntry(buf, want) {
  let i = 0;
  while (i < buf.length - 4) {
    if (buf.readUInt32LE(i) === 0x04034b50) {
      const method = buf.readUInt16LE(i + 8);
      const compSize = buf.readUInt32LE(i + 18);
      const nameLen = buf.readUInt16LE(i + 26);
      const extraLen = buf.readUInt16LE(i + 28);
      const fname = buf.toString('utf8', i + 30, i + 30 + nameLen);
      const ds = i + 30 + nameLen + extraLen;
      if (fname === want) {
        const raw = buf.slice(ds, ds + compSize);
        try { return method === 8 ? zlib.inflateRawSync(raw) : raw; } catch (e) { return null; }
      }
      if (compSize > 0) { i = ds + compSize; continue; }
    }
    i++;
  }
  return null;
}
const decode = s => String(s)
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function paragraphsOf(buf) {
  const xml = unzipEntry(buf, 'word/document.xml');
  if (!xml) return [];
  const s = xml.toString('utf8');
  const paras = s.match(/<w:p[ >][\s\S]*?<\/w:p>/g) || [];
  return paras.map(p => decode((p.match(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g) || [])
    .map(t => (t.match(/<w:t[^>]*>([\s\S]*?)<\/w:t>/) || [])[1] || '').join('')));
}

(async () => {
  console.log('=== 1) 解析 PDF（前 ' + maxPages + ' 页）===');
  const bin = fs.readFileSync(file);
  const ab = new Uint8Array(bin).buffer;
  const ir = await px.extractPDF(ab, { pdfjs: pdfjs, maxPages: maxPages });
  console.log('  块数 ' + ir.blocks.length + '，正文基准字号 ' + ir.bodySize);
  const containers = ir.blocks.filter(b => b.type === 'container');
  containers.forEach((c, i) => {
    const first = ((c.columns || [])[0] || {}).blocks || [];
    const head = first.length ? String((first[0].runs || []).map(r => r.t).join('')).slice(0, 40) : '';
    console.log('  container#' + i + ' 列数 ' + (c.columns || []).length + ' 首块 ' + JSON.stringify(head));
  });
  console.log('  IR 前 8 块：');
  ir.blocks.slice(0, 8).forEach((b, i) => {
    const t = b.type === 'container'
      ? '[container ' + (b.columns || []).length + ' 栏]'
      : (b.runs || []).map(r => r.t).join('').slice(0, 46);
    console.log('    #' + i + ' ' + b.type + ': ' + JSON.stringify(t));
  });

  console.log('\n=== 2) 真实翻译（engine=' + engine + '）===');
  const t0 = Date.now();
  const res = await tr.translateIR(ir, {
    apiUrl: API, engine: engine, target: 'zh-CN',
    protectSymbols: true, useTM: false, glossary: [],
    onProgress: () => { }
  });
  console.log('  成功 ' + res.translated + ' / 兜底 ' + res.fallback + ' / 缓存 ' + res.fromCache +
    ' / 调用 ' + res.calls + ' / 用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + ' 秒' +
    (res.engineSwitched ? ' / 已切换引擎 ' + res.engineSwitched + ' 次' : ''));

  console.log('\n=== 3) 生成 Word ===');
  const base = path.basename(file).replace(/\.[^.]+$/, '');
  const r = await rd.renderDocx(ir, {
    docx: D, fileName: base + '-灵译-中文-e2e',
    title: base + '-灵译-中文-e2e', bodySize: ir.bodySize
  });
  const buf = r.blob._buf || (r.blob.parts && r.blob.parts[0]);
  fs.mkdirSync(OUTDIR, { recursive: true });
  const outFile = path.join(OUTDIR, base + '-灵译-中文-e2e.docx');
  fs.writeFileSync(outFile, buf);
  console.log('  已写出 ' + outFile + '  (' + (buf.length / 1024).toFixed(1) + ' KB)');

  console.log('\n=== 4) 结果统计 ===');
  const paras = paragraphsOf(buf);
  const all = paras.join('');
  const cjk = (all.match(/[\u2e80-\u9fff]/g) || []).length;
  const lat = (all.match(/[A-Za-z]/g) || []).length;
  console.log('  段落 ' + paras.length + '，中文 ' + cjk + ' / 英文 ' + lat +
    ' → 中文占比 ' + (cjk / Math.max(1, cjk + lat) * 100).toFixed(1) + '%');
  const dirty = paras.filter(t => /[\u27e6\u27e7]|##[VPT]\d+##/.test(t));
  console.log('  残留标记段落 ' + dirty.length + (dirty.length ? ' 例: ' + JSON.stringify(dirty[0].slice(0, 60)) : ' ✓'));
  console.log('\n  前 14 个非空段落（阅读顺序验收）：');
  paras.filter(t => t.trim()).slice(0, 14).forEach((t, i) => console.log('    ' + (i + 1) + '. ' + JSON.stringify(t.slice(0, 70))));
})();
