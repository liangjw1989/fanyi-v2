/* probe-order.js — 离线检查"分栏阅读顺序"：区域划分 + 块顺序（不联网）
 *
 * 用法: node test/tools/probe-order.js <源PDF> [页数]
 * 为什么需要：Word 产出里一句话被切在左右两栏之间（左半句→右半句→左半句），
 * 需要确认 extractPDF 的区域划分和 buildBlocks 的行顺序是否把整栏读完再换栏。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'src');
const DL = path.join(ROOT, '.dl');

const pdfPath = process.argv[2];
const pages = parseInt(process.argv[3] || '2', 10);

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
for (const f of ['core.js', 'layout.js', 'pdf-extract.js', 'pdf-font.js', 'render-pdf-inplace.js']) {
  vm.runInContext(fs.readFileSync(path.join(SRC, f), 'utf8'), ctx, { filename: f });
}
const px = sb.LingyiPdfExtract, lay = sb.LingyiLayout, R = sb.LingyiPdfInPlace;

(async () => {
  const bytes = new Uint8Array(fs.readFileSync(pdfPath));
  const ir = await px.extractPDF(
    { arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) },
    { pdfjs: pdfjs, fileName: path.basename(pdfPath), maxPages: pages }
  );

  console.log('=== 页面尺寸 ===');
  ir.pages.forEach(p => console.log('  页 ' + p.number + '  ' + p.width + ' x ' + p.height + '  行 ' + (p.lines || []).length));

  /* 区域划分（analyzePage 走的就是这条路） */
  console.log('\n=== 区域划分（看是否把通栏/两栏分开） ===');
  ir.blocks.forEach(b => {
    if (b.type === 'container' && b.columns) {
      b.columns.forEach(c => console.log('  页 ' + b.page + '  container 子块 ' + c.length + ' 个，首块 x=' + (c[0] && c[0].x)));
    }
  });

  /* 行顺序（buildBlocks 用的就是 layout.orderByColumns） */
  const blocksPages = R.buildBlocks(ir.pages.map(p => ({
    number: p.number, width: p.width, height: p.height,
    lines: (p.lines || []).map(l => ({ x: l.x, x1: l.x1, y: l.y, size: l.size, text: l.text }))
  })));
  console.log('\n=== 块顺序（页 1，前 24 块） ===');
  const p1 = blocksPages[0] || { blocks: [] };
  p1.blocks.slice(0, 24).forEach((b, i) => {
    const t = String(b.text).replace(/\s+/g, ' ');
    console.log('  #' + i + '  x=' + Math.round(b.x) + ' y=' + Math.round(b.top) + ' h=' + Math.round(b.height) +
      '  ' + JSON.stringify(t.slice(0, 78)));
  });

  /* 直接对比 orderByColumns 与 y 排序：看左右栏是否被交替 */
  const lines = (ir.pages[0].lines || []).map(l => ({ x: l.x, x1: l.x1, y: l.y, size: l.size, text: l.text }));
  const byY = lines.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
  const byCol = lay.orderByColumns(lines, ir.pages[0].width);
  const seq = arr => arr.slice(0, 8).map(l => Math.round(l.x)).join(',');
  console.log('\n=== 首 8 行的 x 序列 ===');
  console.log('  按 y:   ' + seq(byY));
  console.log('  按栏:   ' + seq(byCol));
  const gutter = lay.findGutterByCoverage(lines, ir.pages[0].width);
  console.log('  走廊:   ' + (gutter ? '[' + Math.round(gutter[0]) + ',' + Math.round(gutter[1]) + ']' : '无'));
  const bands = lay.columnBands(lines, ir.pages[0].width);
  console.log('  横带:   ' + (bands ? bands.bands.map(b => b.kind === 'span' ? 'span(' + b.lines.length + ')' : 'cols(' + b.left.length + '/' + b.right.length + ')').join(' + ') : '无'));
})().catch(e => { console.error('失败:', e && e.stack || e); process.exit(1); });
