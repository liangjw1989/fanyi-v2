/* reading-order.test.js — 分栏阅读顺序（通栏行当分界、带内先左栏后右栏）
 *
 * 为什么需要：用户的真实 PDF（Springer 首页：标题/摘要通栏，正文两栏）翻译后
 * 一句话被切成"左半句→右半句→左半句"：
 *   "⟦1⟧水平仍处于正常范围内，反映出完整的" / "德克萨斯大学奥斯汀分校…" /
 *   "精液（pH<7），而睾丸体积和血清FSH"
 * 根因是整页被当成单栏、行按 y 排序后左右栏逐行交替。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');

const sb = {
  console, Math, Object, Array, String, Number, Map, Set, Uint8Array, DataView, ArrayBuffer,
  Error, JSON, isFinite, parseInt, parseFloat, atob, setTimeout, clearTimeout, Promise, Date,
  RegExp, TextEncoder, Blob: function () { }, URL: {}, fetch: null,
  document: { createElement: () => ({ style: {}, textContent: '', innerHTML: '' }) }
};
sb.globalThis = sb; sb.window = sb;
const ctx = vm.createContext(sb);
for (const f of ['core.js', 'layout.js', 'pdf-font.js', 'render-pdf-inplace.js']) {
  vm.runInContext(fs.readFileSync(path.join(SRC, f), 'utf8'), ctx, { filename: f });
}
const lay = sb.LingyiLayout, R = sb.LingyiPdfInPlace;

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('    ✓ ' + name); }
  else { fail++; console.log('    ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

/* 造一页"顶部通栏 + 下方双栏"的行 */
function makePage() {
  const lines = [];
  lines.push({ x: 50, x1: 545, y: 700, size: 16, text: '标题：一项系统性综述' });
  lines.push({ x: 50, x1: 544, y: 682, size: 16, text: '第二行标题' });
  for (let i = 0; i < 3; i++) {
    lines.push({ x: 50, x1: 545, y: 660 - i * 14, size: 10, text: '摘要第' + (i + 1) + '行的通栏文字' });
  }
  /* 左右两栏交错插入（模拟 PDF 内容流顺序） */
  for (let i = 0; i < 7; i++) {
    const y = 600 - i * 14;
    lines.push({ x: 50, x1: 289, y: y, size: 10, text: 'L' + i + ' 左栏正文' });
    lines.push({ x: 306, x1: 545, y: y, size: 10, text: 'R' + i + ' 右栏正文' });
  }
  return lines;
}

console.log('=== 1) orderByColumns：带内先读完左栏再读右栏 ===');
{
  const lines = makePage();
  const out = lay.orderByColumns(lines, 495);
  const seq = out.map(l => l.text);
  console.log('    顺序: ' + seq.map(t => t.slice(0, 3)).join(' | '));
  check('标题在最前（通栏行当分界，不受 y 交错影响）', seq[0] === '标题：一项系统性综述', seq[0]);
  check('摘要紧跟标题', /^摘要第1行/.test(seq[2] || ''), seq[2]);
  const li = seq.findIndex(t => /^L0 /.test(t));
  const ri = seq.findIndex(t => /^R0 /.test(t));
  check('左栏首行在右栏首行之前', li >= 0 && ri >= 0 && li < ri, 'L0@' + li + ' R0@' + ri);
  /* 左栏 7 行必须连续，不能与右栏交错 */
  const leftRun = seq.slice(li, li + 7);
  check('左栏 7 行连续不被打断', leftRun.every(t => /^L/.test(t)), leftRun.join(','));
  check('左栏后再读右栏 7 行', seq.slice(ri, ri + 7).every(t => /^R/.test(t)), seq.slice(ri, ri + 7).join(','));
  check('总行数不变（不丢内容）', out.length === lines.length, out.length + '/' + lines.length);
  /* 左栏内部仍然从上到下 */
  check('左栏内部自上而下', /^L0 /.test(seq[li]) && /^L6 /.test(seq[li + 6]), seq[li] + ' → ' + seq[li + 6]);
}

console.log('\n=== 2) 单栏页面：顺序完全不变（按 y 自上而下）===');
{
  const lines = [];
  for (let i = 0; i < 12; i++) {
    lines.push({ x: 50, x1: 545, y: 700 - i * 14, size: 10, text: '第' + i + '行通栏正文' });
  }
  const out = lay.orderByColumns(lines, 495);
  check('没有被误判成双栏', out.map(l => l.text).join(',') === lines.map(l => l.text).join(','));
  check('第一行是最上面那行', out[0].text === '第0行通栏正文', out[0].text);
  check('columnBands 返回 null', lay.columnBands(lines, 495) === null);
}

console.log('\n=== 3) 只有一两行在侧边时不拆（避免把页眉/脚注当栏）===');
{
  const lines = [];
  for (let i = 0; i < 10; i++) lines.push({ x: 50, x1: 545, y: 700 - i * 14, size: 10, text: '正文' + i });
  lines.push({ x: 50, x1: 120, y: 520, size: 8, text: '脚注' });
  lines.push({ x: 306, x1: 380, y: 508, size: 8, text: '脚注2' });
  check('columnBands 不误判', lay.columnBands(lines, 495) === null);
}

console.log('\n=== 4) analyzePage：通栏/两栏分别成区域 ===');
{
  const lines = makePage();
  const items = lines.map(l => ({
    x0: l.x, x1: l.x1, y0: l.y, y1: l.y + l.size, size: l.size, str: l.text
  }));
  const regions = lay.analyzePage(items, { pageWidth: 495 });
  console.log('    区域数: ' + regions.length + '  ' +
    regions.map(r => '[' + Math.round(r.box.x0) + '~' + Math.round(r.box.x1) + (r.spanning ? ' 通栏' : '') + ' ' + r.lines.length + '行]').join(' '));
  check('区域数 ≥ 3（标题带 + 摘要带 + 左右栏）', regions.length >= 3, String(regions.length));
  const cols = regions.filter(r => !r.spanning && r.lines.length >= 4);
  check('存在两个双栏区域', cols.length >= 2, String(cols.length));
  if (cols.length >= 2) {
    check('左栏区域在左、右栏区域在右（顺序即阅读顺序）', cols[0].box.x0 < cols[1].box.x0,
      Math.round(cols[0].box.x0) + ' vs ' + Math.round(cols[1].box.x0));
    const t0 = cols[0].lines.map(l => (l.items || []).map(i => i.str || '').join('')).join('');
    check('第一个区域是左栏文字', /左栏/.test(t0), t0.slice(0, 20));
  }
}

console.log('\n=== 5) buildBlocks：块顺序按栏读（不接受逐行交替）===');
{
  const lines = makePage();
  const info = R.buildBlocks([{ number: 1, width: 595, height: 842, lines }])[0];
  console.log('    块数: ' + info.blocks.length);
  info.blocks.forEach((b, i) => console.log('      #' + i + ' ' + JSON.stringify(String(b.text).slice(0, 26))));
  const texts = info.blocks.map(b => String(b.text));
  const li = texts.findIndex(t => /^L0 /.test(t));
  const ri = texts.findIndex(t => /^R0 /.test(t));
  check('左栏块在右栏块之前', li >= 0 && ri >= 0 && li < ri, 'L0@' + li + ' R0@' + ri);
  check('标题块是第一块', /标题/.test(texts[0] || ''), texts[0]);
  /* 关键回归：同一句不能左半句在左栏、右半句在右栏 */
  const interleaved = texts.some((t, i) => /^R\d /.test(t) && /^L\d /.test(texts[i + 1] || ''));
  check('没有"右栏 → 左栏"的回跳（句子不会被切开）', !interleaved);
}

console.log('\n=== 6) 源码护栏 ===');
{
  const src = fs.readFileSync(path.join(SRC, 'layout.js'), 'utf8');
  const rp = fs.readFileSync(path.join(SRC, 'render-pdf-inplace.js'), 'utf8');
  check('导出 orderByColumns / columnBands / findGutterByCoverage',
    /orderByColumns/.test(src) && /columnBands/.test(src) && /findGutterByCoverage/.test(src));
  check('analyzePage 在走廊之前先试按带分栏', /let banded = columnBands\(initialLines, contentW/.test(src));
  check('拆行后判不出走廊时退回拆行前的行再判一次',
    /if \(!banded\) banded = columnBands\(rawLines, contentW, opts\)/.test(src));
  check('跨栏拼接行按 item 归属拆回左右栏（不是当通栏分隔带）',
    /const gmid = \(g0 \+ g1\) \/ 2/.test(src) && /function stitches|const stitches = /.test(src));
  check('y 轴方向可显式声明（合成向量带 pageHeight 时 y 向下）', /opts\.yUp === false/.test(src) && /yUp: pg\.yUp !== false/.test(fs.readFileSync(path.join(SRC, 'pdf-extract.js'), 'utf8')));
  check('buildBlocks 用 orderByColumns 决定阅读顺序', /L\.orderByColumns\(rawLines, p\.width\)/.test(rp));
  check('行访问器兼容 x0/y0 与 x/y 两种字段', /function gx\(l\)/.test(src) && /function gy\(l\)/.test(src));
  check('排序方向是 y 递减（PDF y 轴向上）', /function byTop\(a, b\) \{\s*return \(gy\(b\) - gy\(a\)\)/.test(src));
}

console.log('\n' + '='.repeat(52));
console.log('结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
