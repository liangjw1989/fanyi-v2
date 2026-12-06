/* docx-columns.test.js — 验证「分栏还原」真的写进了 Word 的 w:cols
 * 用法: node test/docx-columns.test.js
 *
 * 背景：原来 render-docx 遇到 container（PDF 双栏）会直接拍平成单栏，
 * 导致"Word 排版不像原文"。现在应输出 word/section 的 w:cols=2。
 * 这里用一个最小的 docx 库替身，把它收到的 sections 原样记录下来，
 * 再用真实的 docx 库做一次 XML 层验证（若可用）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const SRC = path.join(__dirname, '..', 'src');

/* ---- 最小 docx 替身：记录构造参数，Packer 直接吐 JSON ---- */
function makeDocxMock() {
  const seen = { sections: null, documentCalls: 0 };
  class Paragraph {
    constructor(o) { Object.assign(this, o || {}); this._kind = 'p'; }
  }
  class TextRun { constructor(o) { Object.assign(this, o || {}); this._kind = 'r'; } }
  class Table { constructor(o) { Object.assign(this, o || {}); this._kind = 'tbl'; } }
  class TableRow { constructor(o) { Object.assign(this, o || {}); } }
  class TableCell { constructor(o) { Object.assign(this, o || {}); } }
  class PageBreak { constructor() { this._kind = 'br'; } }
  class ImageRun { constructor(o) { Object.assign(this, o || {}); } }
  class Header { constructor(o) { Object.assign(this, o || {}); this._kind = 'header'; } }
  class Footer { constructor(o) { Object.assign(this, o || {}); this._kind = 'footer'; } }
  class Document {
    constructor(o) { seen.documentCalls++; seen.sections = o.sections; Object.assign(this, o); }
  }
  const Packer = {
    toBlob: async () => ({ size: 1, type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
  };
  const D = {
    Document: Document, Packer: Packer, Paragraph: Paragraph, TextRun: TextRun,
    Table: Table, TableRow: TableRow, TableCell: TableCell, PageBreak: PageBreak,
    ImageRun: ImageRun, Header: Header, Footer: Footer,
    PageNumber: { CURRENT: 'CURRENT', TOTAL_PAGES: 'TOTAL_PAGES', CURRENT_SECTION: 'SECTION' },
    AlignmentType: { CENTER: 'center', LEFT: 'left', RIGHT: 'right', START: 'start', JUSTIFIED: 'both' },
    HeadingLevel: { HEADING_1: 'Heading1', HEADING_2: 'Heading2', HEADING_3: 'Heading3' },
    WidthType: { PERCENTAGE: 'pct', DXA: 'dxa' },
    BorderStyle: { SINGLE: 'single' },
    ShadingType: { CLEAR: 'clear' },
    VerticalAlign: { CENTER: 'center' },
    TableLayoutType: { FIXED: 'fixed' }
  };
  return { D: D, seen: seen };
}

function loadSandbox(D) {
  const sb = {
    console, setTimeout, clearTimeout, Promise, JSON, Math, Date, Object, Array, String, Number,
    RegExp, Error, isFinite, parseInt, parseFloat, Uint8Array, ArrayBuffer, TextEncoder,
    Blob: function (p, o) { this.parts = p; this.type = (o || {}).type; },
    URL: { createObjectURL: () => 'blob:x' }, atob: s => Buffer.from(s, 'base64').toString('binary')
  };
  sb.globalThis = sb; sb.window = sb;
  sb.document = { createElement: () => ({ style: {}, textContent: '', innerHTML: '' }) };
  const ctx = vm.createContext(sb);
  for (const f of ['core.js', 'render-docx.js']) {
    vm.runInContext(fs.readFileSync(path.join(SRC, f), 'utf8'), ctx, { filename: f });
  }
  return sb;
}

let pass = 0, fail = 0;
const check = (n, c, extra) => { if (c) { console.log('  \u2713 ' + n); pass++; } else { console.log('  \u2717 ' + n + (extra ? '  → ' + extra : '')); fail++; } };

/** 造一个"单栏正文 + 双栏容器 + 收尾单栏"的 IR */
function mkIR() {
  const core = { uid: (p) => p + Math.random().toString(36).slice(2, 6) };
  const P = t => ({ id: 'b' + Math.random(), type: 'paragraph', runs: [{ t: t }], size: 10.5 });
  return {
    meta: { fileName: 'twocol.docx', title: 'twocol' },
    bodySize: 10.5,
    page: { width: 595, height: 842, margins: [50, 50, 55, 55] },
    blocks: [
      P('单栏大标题'),
      {
        id: 'c1', type: 'container', columns: [
          { x: 50, blocks: [P('左栏第一段'), P('左栏第二段')] },
          { x: 316, blocks: [P('右栏第一段'), P('右栏第二段')] }
        ]
      },
      P('收尾单栏段落')
    ]
  };
}

(async () => {
  console.log('=== 1) 双栏容器应生成 w:cols=2 的独立节 ===');
  {
    const mock = makeDocxMock();
    const sb = loadSandbox(mock.D);
    await sb.LingyiRenderDocx.renderDocx(mkIR(), { docx: mock.D, fileName: 'twocol', bodySize: 10.5 });
    const secs = mock.seen.sections || [];
    console.log('    生成节数: ' + secs.length);
    secs.forEach((s, i) => {
      const c = s.properties && s.properties.column;
      console.log('      节' + (i + 1) + ': 段落数=' + (s.children || []).length +
        '  分栏=' + (c ? c.count : '无') +
        '  页面=' + (s.properties.page && s.properties.page.size ? '有' : '无'));
    });
    check('节数 ≥ 2（分栏单独成节）', secs.length >= 2, '实际 ' + secs.length);
    const colSec = secs.find(s => s.properties && s.properties.column);
    check('存在分栏节且 count=2', !!colSec && colSec.properties.column.count === 2);
    check('分栏节包含左右栏共 4 段', !!colSec && colSec.children.length === 4,
      colSec ? String(colSec.children.length) : 'n/a');
    check('非分栏节不含 column 属性',
      secs.filter(s => !(s.properties && s.properties.column)).length >= 1);
    check('每节都带页面尺寸与边距',
      secs.every(s => s.properties.page && s.properties.page.size && s.properties.page.margin));
  }

  console.log('\n=== 2) 单栏文档不应凭空产生分栏节 ===');
  {
    const mock = makeDocxMock();
    const sb = loadSandbox(mock.D);
    const ir = mkIR();
    ir.blocks = [ir.blocks[0], ir.blocks[2]];
    await sb.LingyiRenderDocx.renderDocx(ir, { docx: mock.D, fileName: 'one', bodySize: 10.5 });
    const secs = mock.seen.sections || [];
    check('只有 1 节', secs.length === 1, '实际 ' + secs.length);
    check('没有 column 属性', !secs.some(s => s.properties && s.properties.column));
  }

  console.log('\n=== 3) 用真实 docx 库验证生成的 XML 含 w:cols（若已安装）===');
  {
    let real = null;
    try { real = require('docx'); } catch (e) { }
    if (!real) {
      console.log('    （本机未安装 docx 包，此项不计入；浏览器运行时用的是 CDN 版本）');
    } else {
      const sb = loadSandbox(real);
      const r = await sb.LingyiRenderDocx.renderDocx(mkIR(), { docx: real, fileName: 'twocol', bodySize: 10.5 });
      let xml = '';
      if (r && r.blob && typeof r.blob.arrayBuffer === 'function') {
        const ab = await r.blob.arrayBuffer();
        const buf = Buffer.from(ab);
        const zlib = require('zlib');
        let i = 0;
        while (i < buf.length - 4) {
          if (buf.readUInt32LE(i) === 0x04034b50) {
            const method = buf.readUInt16LE(i + 8);
            const compSize = buf.readUInt32LE(i + 18);
            const nameLen = buf.readUInt16LE(i + 26);
            const extraLen = buf.readUInt16LE(i + 28);
            const fname = buf.toString('utf8', i + 30, i + 30 + nameLen);
            const ds = i + 30 + nameLen + extraLen;
            if (fname === 'word/document.xml') {
              const raw = buf.slice(ds, ds + compSize);
              xml = (method === 8 ? zlib.inflateRawSync(raw) : raw).toString('utf8');
              break;
            }
            if (compSize > 0) { i = ds + compSize; continue; }
          }
          i++;
        }
      }
      if (!xml) { console.log('    （未能从 blob 里解出 document.xml，跳过该项）'); }
      else {
        const cols = [...xml.matchAll(/<w:cols[^>]*w:num="(\d+)"/g)].map(m => m[1]);
        console.log('    XML 里的 w:cols w:num: ' + JSON.stringify(cols));
        check('XML 含 w:cols w:num="2"', cols.includes('2'));
        check('XML 含 w:sectPr（多节）', (xml.match(/<w:sectPr/g) || []).length >= 2);
      }
    }
  }

  console.log('\n=== 4) 页眉页脚必须挂在"节对象顶层" ===');
  {
    const mock = makeDocxMock();
    const sb = loadSandbox(mock.D);
    const ir = mkIR();
    ir.meta.headerFooter = { header: ['Journal of Assisted Reproduction and Genetics (2026) 43:2307–2314'], footer: [] };
    await sb.LingyiRenderDocx.renderDocx(ir, { docx: mock.D, fileName: 'hf', bodySize: 10.5 });
    const secs = mock.seen.sections || [];
    const first = secs[0] || {};
    console.log('    节数=' + secs.length +
      '  顶层 headers=' + (first.headers ? Object.keys(first.headers).join(',') : '无') +
      '  顶层 footers=' + (first.footers ? Object.keys(first.footers).join(',') : '无'));
    /* 对照：IR 里没有页眉时不应凭空生成 headers */
    const mock2 = makeDocxMock();
    const sbNo = loadSandbox(mock2.D);
    await sbNo.LingyiRenderDocx.renderDocx(mkIR(), { docx: mock2.D, fileName: 'nohf', bodySize: 10.5 });
    const secs2 = mock2.seen.sections || [];
    check('没有 IR 页眉时确实不生成 headers', secs2.every(x => !x.headers));
    check('节对象顶层有 headers.default', !!(first.headers && first.headers.default));
    check('节对象顶层有 footers.default（页码）', !!(first.footers && first.footers.default));
    check('headers 不在 properties 里（放错了会被 docx 静默丢弃）',
      !(first.properties && first.properties.headers));
    check('每节都带页眉页脚', secs.every(x => (x.headers && x.headers.default) && (x.footers && x.footers.default)));
  }

  console.log('\n=== 5) 真实 docx 库：header1.xml 有分隔线、footer1.xml 有页码域 ===');
  {
    const zlib = require('zlib');
    let real = null;
    try {
      const vsb = { console, Math, Date, JSON, Object, Array, String, Number, RegExp, Error, Map, Set,
        Uint8Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, Buffer, setTimeout, clearTimeout,
        Promise, parseInt, parseFloat, isFinite,
        Blob: function () { }, URL: {}, atob: s2 => Buffer.from(s2, 'base64').toString('binary') };
      vsb.globalThis = vsb; vsb.window = vsb;
      vsb.document = { createElement: () => ({ style: {}, textContent: '', innerHTML: '' }) };
      const vc = vm.createContext(vsb);
      const vendor = path.join(__dirname, '..', 'vendor', 'docx.umd.js');
      if (!fs.existsSync(vendor)) throw new Error('no vendor');
      vm.runInContext(fs.readFileSync(vendor, 'utf8'), vc, { filename: 'docx.umd.js' });
      real = vsb.docx || (vsb.exports && vsb.exports.docx) || null;
      if (real && real.Packer && real.Packer.toBuffer) {
        real.Packer.toBlob = doc => real.Packer.toBuffer(doc);
      }
    } catch (e) { real = null; }
    if (!real) {
      console.log('    （vendor/docx.umd.js 不可用，本节跳过）');
    } else {
      const sb2 = loadSandbox(real);
      const ir = mkIR();
      ir.meta.headerFooter = { header: ['Journal of Assisted Reproduction and Genetics (2026) 43:2307–2314'], footer: [] };
      const r = await sb2.LingyiRenderDocx.renderDocx(ir, { docx: real, fileName: 'hf2', bodySize: 10.5 });
      let buf = null;
      const blob = r && r.blob;
      if (blob && Buffer.isBuffer(blob)) buf = blob;
      else if (blob && typeof blob.arrayBuffer === 'function') buf = Buffer.from(await blob.arrayBuffer());
      else if (blob && blob._buf) buf = await blob._buf;
      const pick = (want) => {
        if (!buf) return '';
        let i = 0;
        while (i < buf.length - 4) {
          if (buf.readUInt32LE(i) === 0x04034b50) {
            const method = buf.readUInt16LE(i + 8), compSize = buf.readUInt32LE(i + 18);
            const nameLen = buf.readUInt16LE(i + 26), extraLen = buf.readUInt16LE(i + 28);
            const fname = buf.toString('utf8', i + 30, i + 30 + nameLen);
            const ds = i + 30 + nameLen + extraLen;
            if (fname === want) {
              const rawb = buf.slice(ds, ds + compSize);
              return (method === 8 ? zlib.inflateRawSync(rawb) : rawb).toString('utf8');
            }
            if (compSize > 0) { i = ds + compSize; continue; }
          }
          i++;
        }
        return '';
      };
      const head = pick('word/header1.xml');
      const foot = pick('word/footer1.xml');
      console.log('    header1.xml: ' + (head ? head.length + ' 字符' : '不存在'));
      console.log('    footer1.xml: ' + (foot ? foot.length + ' 字符' : '不存在'));
      check('生成了 word/header1.xml', !!head);
      check('页眉含期刊跑页文字', head.indexOf('Journal of Assisted Reproduction') >= 0);
      check('页眉含分隔线（w:pBdr）', head.indexOf('pBdr') >= 0);
      check('生成了 word/footer1.xml', !!foot);
      check('页脚含 PAGE 与 NUMPAGES 域',
        foot.indexOf('PAGE') >= 0 && foot.indexOf('NUMPAGES') >= 0);
    }
  }

  console.log('\n====================================================');
  console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
  console.log('====================================================');
  process.exit(fail ? 1 : 0);
})();
