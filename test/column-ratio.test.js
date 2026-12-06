/* ============================================================================
 * 灵译 · 栏宽比例 / 表格页保护 / 分栏分隔 回归测试
 * ----------------------------------------------------------------------------
 * 背景（用户反馈）：「之前那一篇无精子症相关的文献翻译还行，像这样的左右比例有欠缺」
 * 源文件是 Frontiers 版式：左边一条**窄元信息栏**（OPEN ACCESS / EDITED BY /
 * REVIEWED BY / CITATION / COPYRIGHT），右边一栏**宽正文**，比例约 3:7。
 *
 * 这一组测试锁住三件事：
 *   1. 窄侧栏 + 宽正文页要分成两个区域，且不能被"底部一条通栏页脚"带跑；
 *   2. 整页宽表格不许被"分栏"拆开（否则表格变两列文字）；
 *   3. 居中排版的数字表格要能按"列分界（空档中点）"识别出正确列数。
 * 以及 Word 侧：不等宽栏要写成 w:cols 的 w:col 子项、栏间要有分栏符、
 * 分页要用"下一节从新页开始"（否则双栏节后多出一张空白页）。
 * ========================================================================== */
'use strict';

const path = require('path');
const fs = require('fs');
const vm = require('vm');

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

const ROOT = path.join(__dirname, '..');
const loadLayout = () => {
  const sb = { console, Math, Object, Array, String, Number, Map, Set, Error, JSON, isFinite, parseFloat, parseInt };
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'layout.js'), 'utf8'), sb, { filename: 'layout.js' });
  return sb.LingyiLayout;
};
const L = loadLayout();

/* 造一条行：cells = [{x0,x1,text}]，y 向下（y0 小 = 靠上）。
 * 注意返回的是**片段数组**（analyzePage / groupLines 吃的是 item 列表），
 * 不是行对象 —— 直接 push 行对象会让 groupLines 把所有行当成一个片段。 */
const mkItems = (cells, y, size) => cells.map(c => ({
  str: c.text, x0: c.x0, x1: c.x1, y0: y, y1: y + (size || 10), size: size || 10
}));

console.log('=== 1) 窄侧栏 + 宽正文：不能被通栏页脚带跑 ===');
{
  const items = [];
  for (let i = 0; i < 20; i++) {
    items.push.apply(items, mkItems([{ x0: 50, x1: 170, text: '侧栏第' + i + '行内容' }], 100 + i * 14));
  }
  for (let i = 0; i < 20; i++) {
    items.push.apply(items, mkItems([{ x0: 210, x1: 540, text: '正文第' + i + '行内容' }], 100 + i * 14));
  }
  /* 底部一条横跨整页的页脚（这正是把侧栏判成"通栏"的元凶） */
  items.push.apply(items, mkItems([{ x0: 50, x1: 540, text: 'Frontiers in Endocrinology frontiersin.org' }], 760));
  const regions = L.analyzePage(items, {});
  check('分成 2 个区域（侧栏 + 正文）', regions.length === 2, '实际 ' + regions.length);
  if (regions.length >= 2) {
    const narrow = regions[0], wide = regions[1];
    check('侧栏宽度 ≈ 120pt', Math.abs((narrow.span ? narrow.span.width : narrow.box.x1 - narrow.box.x0) - 120) <= 30,
      '实际 ' + Math.round(narrow.span ? narrow.span.width : narrow.box.x1 - narrow.box.x0));
    /* 正文栏的真实宽度必须按"行左起点众数 + 右端点 90 分位"算，
     * 否则底部那条通栏页脚会把包围盒撑到 490，下游据此判通栏 → 拍平。 */
    check('正文宽度 ≈ 330pt（不把通栏页脚算进来）',
      Math.abs((wide.span ? wide.span.width : wide.box.x1 - wide.box.x0) - 330) <= 40,
      '实际 ' + Math.round(wide.span ? wide.span.width : wide.box.x1 - wide.box.x0));
    check('正文比侧栏宽（比例没被拉平）', (wide.span ? wide.span.width : 0) > (narrow.span ? narrow.span.width : 0) * 1.8);
    check('侧栏不对等于通栏（spanning=false）', !narrow.spanning);
    check('正文不对等于通栏（spanning=false）', !wide.spanning);
  }
}

console.log('=== 2) 整页宽表格：不许被分栏拆开 ===');
{
  const items = [];
  /* 列间距 22pt（> countCells 的 20pt 门槛），7 列 × 14 行 */
  const xs = [50, 120, 190, 260, 330, 400, 470];
  for (let r = 0; r < 14; r++) {
    const cells = xs.map((x, i) => ({ x0: x, x1: x + 48, text: 'c' + r + '_' + i }));
    items.push.apply(items, mkItems(cells, 100 + r * 16));
  }
  const regions = L.analyzePage(items, {});
  check('整页表格只产出 1 个区域', regions.length === 1, '实际 ' + regions.length);
  check('该区域标记为通栏（spanning）', regions.length === 1 && !!regions[0].spanning);
  check('该区域宽度接近整页（没有被切成两栏）',
    regions.length === 1 && (regions[0].box.x1 - regions[0].box.x0) > 400,
    regions.length === 1 ? String(Math.round(regions[0].box.x1 - regions[0].box.x0)) : '');

  const tbl = L.detectTable(regions[0].lines, {});
  check('整页表格能被 detectTable 识别', !!tbl);
  if (tbl) {
    check('识别出 7 列', tbl.colCount === 7, '实际 ' + tbl.colCount);
    check('识别出 14 行', tbl.rowCount === 14, '实际 ' + tbl.rowCount);
  }
}

console.log('=== 3) 居中排版的数字表格：按"列分界"而不是"左边界"聚类 ===');
{
  /* 模拟真实表格：数字列居中 → 同列各行的左边界随内容长度漂（±12pt），
   * 旧算法按左边界聚类会把 7 列裂成十几列而整表被拒。 */
  const items = [];
  const centers = [110, 230, 300, 360, 420, 470, 520];
  const widths = [95, 30, 60, 34, 46, 46, 40];
  for (let r = 0; r < 12; r++) {
    const cells = centers.map((c, i) => {
      const w = widths[i] - (r % 3) * 4;             // 内容长短不同 → 左边界漂移
      return { x0: c - w / 2, x1: c + w / 2, text: 'x' + r + '_' + i + (i === 3 ? '' : '') };
    });
    items.push.apply(items, mkItems(cells, 100 + r * 16, 7));
  }
  const tLines = L.groupLines(items);
  const tbl = L.detectTable(tLines, {});
  check('居中列也能识别成表格', !!tbl);
  if (tbl) {
    check('列数仍为 7（没有裂成十几列）', tbl.colCount === 7, '实际 ' + tbl.colCount);
    check('行数 12', tbl.rowCount === 12, '实际 ' + tbl.rowCount);
    check('填充率足够（≥0.55）', tbl.fillRatio >= 0.55, String(tbl.fillRatio));
    check('返回列分界 walls', Array.isArray(tbl.walls) && tbl.walls.length === tbl.colCount - 1);
  }
}

console.log('=== 4) Word：不等宽栏 + 分栏符 + 分页用新节 ===');
{
  const src = fs.readFileSync(path.join(ROOT, 'src', 'render-docx.js'), 'utf8');
  check('引入 Column（写每栏宽度要用它）', /Header, Footer, PageNumber, Column, ColumnBreak/.test(src));
  check('引入 ColumnBreak（栏间显式分栏）', /ColumnBreak/.test(src));
  check('colWeights 会算出各栏权重', /const colWeights = \(weights, count\) =>/.test(src));
  check('几乎等宽时不写死 w:col', /\(max - min\) \/ max < 0\.08\) return null/.test(src));
  check('生成 w:cols 的 w:col 子项', /equalWidth: false,/.test(src) && /new Column\(\{ width:/.test(src));
  check('栏与栏之间插入 ColumnBreak', /new Paragraph\(\{ children: \[new ColumnBreak\(\)\] \}\)/.test(src));
  check('分页改用"下一节从新页开始"', /nextPagePending = true/.test(src) && /props\.type = 'nextPage'/.test(src));
  check('不再用空的 PageBreak 段落分页', !/new Paragraph\(\{ children: \[new PageBreak\(\)\] \}\)/.test(src));
}

/* ---- 真实 docx 库：验证 w:cols 里确实写出了两种栏宽 ---- */
console.log('=== 5) 真实 docx 库：w:cols 写出可见的不等宽 ===');
{
  const vendor = path.join(ROOT, 'vendor', 'docx.umd.js');
  if (!fs.existsSync(vendor)) {
    console.log('  （跳过：本机没有 vendor/docx.umd.js）');
  } else {
    const sb = {
      console, Math, Object, Array, String, Number, Map, Set, Uint8Array, Error, JSON, Promise, Date, RegExp,
      TextEncoder, TextDecoder, isFinite, parseInt, parseFloat, atob, btoa,
      setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, Buffer, process
    };
    sb.globalThis = sb; sb.window = sb; sb.self = sb;
    sb.document = { createElement: () => ({ style: {}, textContent: '', innerHTML: '' }), createElementNS: () => ({ style: {} }) };
    sb.localStorage = { _d: {}, getItem(k) { return this._d[k] == null ? null : this._d[k]; }, setItem(k, v) { this._d[k] = String(v); }, removeItem(k) { delete this._d[k]; } };
    sb.crypto = { getRandomValues: a => { for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256); return a; } };
    const ctx = vm.createContext(sb);
    vm.runInContext(fs.readFileSync(vendor, 'utf8'), ctx, { filename: 'docx.umd.js' });
    const D = sb.docx || sb.window.docx;
    /* 这个沙箱没有 Blob 支持，改用 toBuffer（与 test/tools/local-docx-e2e.js 一致） */
    D.Packer.toBlob = doc => D.Packer.toBuffer(doc).then(buf => ({ _buf: buf }));
    const zlib = require('zlib');
    /* 用最小 Python 风格：手工从 zip 里抽出 word/document.xml */
    const unzipEntry = (buf, name) => {
      const s = buf.toString('latin1');
      let i = 0;
      while ((i = s.indexOf('PK\u0003\u0004', i)) >= 0) {
        const sig = s.slice(i, i + 4);
        if (sig !== 'PK\u0003\u0004') break;
        const method = buf.readUInt16LE(i + 8);
        const compSize = buf.readUInt32LE(i + 18);
        const nameLen = buf.readUInt16LE(i + 26);
        const extraLen = buf.readUInt16LE(i + 28);
        const fname = buf.slice(i + 30, i + 30 + nameLen).toString('utf8');
        const dataStart = i + 30 + nameLen + extraLen;
        const data = buf.slice(dataStart, dataStart + compSize);
        if (fname === name) return method === 0 ? data : zlib.inflateRawSync(data);
        i = dataStart + compSize;
      }
      return null;
    };

    const core = (() => {
      const c = { console, Math, Object, Array, String, Number, Map, Set, Error, JSON };
      c.globalThis = c;
      vm.createContext(c);
      vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'core.js'), 'utf8'), c, { filename: 'core.js' });
      return c.LingyiCore;
    })();
    const renderer = (() => {
      const r = { console, Math, Object, Array, String, Number, Map, Set, Error, JSON, Promise };
      r.globalThis = r; r.window = r; r.module = { exports: {} };
      r.require = (p) => (p === './core.js' ? core : {});
      r.LingyiCore = core;
      vm.createContext(r);
      vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'render-docx.js'), 'utf8'), r, { filename: 'render-docx.js' });
      return r.LingyiRenderDocx;
    })();

    const ir = core.newIR({
      source: 'pdf', fileName: 'x.pdf',
      page: { width: 595, height: 842, margin: [50, 50, 50, 50] }
    });
    ir.bodySize = 10;
    ir.blocks = [
      { id: 'c1', type: 'container', columns: [
        { width: 140, blocks: [{ id: 'p1', type: 'paragraph', runs: [{ t: '侧栏内容' }], size: 9 }] },
        { width: 320, blocks: [{ id: 'p2', type: 'paragraph', runs: [{ t: '正文内容' }], size: 10 }] }
      ] },
      { id: 'pb', type: 'pagebreak' },
      { id: 'p3', type: 'paragraph', runs: [{ t: '第二页内容' }], size: 10 }
    ];

    (async () => {
      const out = await renderer.renderDocx(ir, { docx: D });
      const blob = out.blob;
      const buf = Buffer.isBuffer(blob) ? blob
        : (blob && blob._buf) ? blob._buf
          : Buffer.from(await blob.arrayBuffer());
      const xml = unzipEntry(Buffer.from(buf), 'word/document.xml');
      check('生成的 docx 里能读到 document.xml', !!xml);
      if (xml) {
        const s = xml.toString('utf8');
        const m = s.match(/<w:cols[^>]*>.*?<\/w:cols>|<w:cols[^>]*\/>/);
        check('写出了 <w:cols>', !!m, m ? m[0].slice(0, 80) : '没有找到');
        if (m) {
          check('w:cols 声明 equalWidth="false"', /w:equalWidth="false"/.test(m[0]), m[0].slice(0, 120));
          const w = (m[0].match(/<w:col w:w="(\d+)"/g) || []).map(x => Number(x.match(/(\d+)/)[1]));
          check('写出两个 w:col 子项', w.length === 2, JSON.stringify(w));
          if (w.length === 2) {
            check('两栏宽度明显不等（窄栏 ≈ 宽栏的 0.44 倍）',
              Math.abs(w[0] / w[1] - 140 / 320) < 0.06, JSON.stringify(w) + ' 比值 ' + (w[0] / w[1]).toFixed(2));
          }
        }
        check('栏间有分栏符 <w:br w:type="column"/>', /w:type="column"/.test(s));
        const types = Array.from(s.matchAll(/<w:type w:val="([a-zA-Z]+)"\/>/g)).map(x => x[1]);
        check('分页节的类型是 nextPage', types.indexOf('nextPage') >= 0, JSON.stringify(types));
      }
    })().then(() => {
      console.log('\n结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
      process.exit(fail ? 1 : 0);
    }).catch(e => {
      console.error(e.stack || e);
      console.log('\n结果：通过 ' + pass + ' 项，失败 ' + (fail + 1) + ' 项');
      process.exit(1);
    });
    return;
  }
}

console.log('\n结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
