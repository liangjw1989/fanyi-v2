/* marker-leak.js — 检查翻译回写后正文里是否残留分段标记（⟦n⟧ / ##Vn## / ##Pn## ...）
 *
 * 用法: node test/tools/marker-leak.js <源PDF> [页数] [引擎]
 * 为什么需要：v2.8.2 的 Word 产出里每个段落开头都带了一个 "⟦1⟧"，
 * 说明译文里混进了标记。这个脚本在 Node 里跑同一套流水线，定位残留发生在哪一层。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'src');
const DL = path.join(ROOT, '.dl');

const pdfPath = process.argv[2];
const pages = parseInt(process.argv[3] || '3', 10);
const engine = process.argv[4] || 'baidu';
const API = process.env.LINGYI_API || 'https://1430386389-cd8v5r6ng0.ap-beijing.tencentscf.com';

const pdfjs = require(path.join(DL, 'pdf-node.js'));
try { pdfjs.GlobalWorkerOptions.workerSrc = path.join(DL, 'pdf-node.worker.js'); } catch (e) { }

const sb = {
  console, Math, Object, Array, String, Number, Map, Set, Uint8Array, DataView, ArrayBuffer,
  Error, JSON, isFinite, parseInt, parseFloat, atob, setTimeout, clearTimeout, Promise, Date,
  RegExp, TextEncoder, Blob: function () { }, URL: {}, fetch: globalThis.fetch,
  document: { createElement: () => ({ style: {}, textContent: '', innerHTML: '' }) }
};
sb.globalThis = sb; sb.window = sb;
const ctx = vm.createContext(sb);
for (const f of ['core.js', 'layout.js', 'pdf-extract.js', 'glossary.js', 'tm.js', 'translate.js',
  'pdf-font.js', 'render-pdf-inplace.js']) {
  vm.runInContext(fs.readFileSync(path.join(SRC, f), 'utf8'), ctx, { filename: f });
}
const px = sb.LingyiPdfExtract, core = sb.LingyiCore, R = sb.LingyiPdfInPlace, tr = sb.LingyiTranslate;

const LEAK = /[\u27e6\u27e7]|##\s*[VPT]?\s*\d+\s*##/;

(async () => {
  const bytes = new Uint8Array(fs.readFileSync(pdfPath));
  const ir = await px.extractPDF(
    { arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) },
    { pdfjs: pdfjs, fileName: path.basename(pdfPath), maxPages: pages }
  );
  const blocksPages = R.buildBlocks(ir.pages.map(p => ({
    number: p.number, width: p.width, height: p.height,
    lines: (p.lines || []).map(l => ({ x: l.x, x1: l.x1, y: l.y, size: l.size, text: l.text }))
  })));
  const flat = [];
  blocksPages.forEach(p => p.blocks.forEach(b => flat.push(b)));
  console.log('页 ' + pages + '  块 ' + flat.length + '  引擎 ' + engine);

  const tmpIr = { blocks: flat.map((b, i) => ({ id: 'ob' + i, type: 'paragraph', runs: [{ t: b.text }] })) };
  const t0 = Date.now();
  const res = await tr.translateIR(tmpIr, {
    apiUrl: API, target: 'zh-CN', engine: engine, mode: 'normal',
    terms: [], useTM: false, protectSymbols: true
  });
  console.log('统计: 成功 ' + res.translated + ' / 兜底 ' + res.fallback + ' / 缓存 ' + res.fromCache +
    ' / 调用 ' + res.calls + ' / 标记丢失 ' + (res.markerLoss || 0) +
    ' / 逐段降级 ' + (res.perSegmentFallback || 0) + ' / 耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');

  let bad = 0;
  const samples = [];
  tmpIr.blocks.forEach((b, i) => {
    const t = core.runsToText(b.runs);
    if (LEAK.test(t)) {
      bad++;
      if (samples.length < 10) samples.push({ i: i, text: t.slice(0, 110) });
    }
  });
  console.log('\n残留标记的块: ' + bad + ' / ' + tmpIr.blocks.length);
  samples.forEach(s => console.log('  #' + s.i + '  ' + JSON.stringify(s.text)));

  /* 把残留字符单独统计出来，便于定位是哪一种标记 */
  const all = tmpIr.blocks.map(b => core.runsToText(b.runs)).join('\n');
  const kinds = {};
  (all.match(/[\u27e6\u27e7]|##\s*[VPT]?\s*\d+\s*##/g) || []).forEach(m => { kinds[m.trim()] = (kinds[m.trim()] || 0) + 1; });
  console.log('\n标记种类: ' + JSON.stringify(kinds));
})().catch(e => { console.error('失败:', e && e.stack || e); process.exit(1); });
