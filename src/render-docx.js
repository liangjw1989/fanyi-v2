/* ============================================================================
 * 灵译 · DOCX 还原渲染器 (render-docx.js)
 * ----------------------------------------------------------------------------
 * 按 IR 骨架重建 Word 文档：字号、加粗、斜体、颜色、对齐、首行缩进、
 * 标题层级、表格（列宽/合并单元格/边框）、图片，全部与原文件一致。
 * 依赖浏览器端 docx UMD（window.docx）。
 * © 2026 灵译 LingYi · 个人使用免费，商业使用需授权（见 LICENSE）
 * ========================================================================== */
(function (root, factory) {
  const core = (typeof module === 'object' && module.exports) ? require('./core.js') : root.LingyiCore;
  const mod = factory(core);
  if (typeof module === 'object' && module.exports) module.exports = mod;
  root.LingyiRenderDocx = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (core) {
  'use strict';

  const TWIP_PER_PT = 20;

  const ALIGN = { left: 'left', center: 'center', right: 'right', justify: 'both' };

  function hex(color, fallback) {
    if (!color) return fallback;
    const c = String(color).replace('#', '').trim();
    if (!/^[0-9a-fA-F]{6}$/.test(c)) return fallback;
    return c.toUpperCase();
  }

  function headingStyle(level) {
    return [null, 'Heading1', 'Heading2', 'Heading3', 'Heading4'][Math.min(4, Math.max(1, level || 1))];
  }

  /**
   * IR → docx Document
   * @param {Object} ir
   * @param {Object} opts { docx, fileName, bodySize }
   */
  function renderDocx(ir, opts) {
    opts = opts || {};
    const D = opts.docx || (typeof root !== 'undefined' && root.docx);
    if (!D) throw new Error('缺少 docx 库，无法生成 Word 文档');
    const { Document, Packer, Paragraph, TextRun, ImageRun, Table, TableRow, TableCell,
      WidthType, AlignmentType, BorderStyle, HeadingLevel, ShadingType, VerticalAlign, PageBreak,
      Header, Footer, PageNumber, Column, ColumnBreak, TabStopType, Tab } = D;

    const bodySize = opts.bodySize || ir.bodySize || 10.5;
    const pageW = ir.page.width, pageH = ir.page.height;
    const m = ir.page.margin || [56.7, 56.7, 56.7, 56.7];
    const contentW = pageW - m[0] - m[2];
    const assets = {};
    (ir.assets || []).forEach(a => assets[a.id] = a);

    function runsOf(b, defSize) {
      const runs = (b.runs && b.runs.length) ? b.runs : [{ t: '' }];
      return runs.map(r => {
        const size = r.size || b.size || defSize || bodySize;
        return new TextRun({
          text: stripOrphanLatin((r.t == null ? '' : String(r.t)).replace(/\n/g, ' ')),
          bold: !!r.b,
          italics: !!r.i,
          underline: r.u ? {} : undefined,
          strike: !!r.strike,
          superScript: !!r.sup,
          subScript: !!r.sub,
          size: Math.round(size * 2),          // half-points
          color: hex(r.color, '000000'),
          font: r.font || undefined
        });
      });
    }

    function paraOf(b, defSize, tight) {
      const o = {
        children: runsOf(b, defSize),
        alignment: ALIGN[(b.align || '').toLowerCase()],
        /* 表格单元格用紧凑行距：默认 1.15 倍行距 + 3pt 段后会让 40 行的表格
         * 撑出一页还多，Word 里就出现"第 7 页只余 6 行 + 大片空白"。
         * 表格内改成单倍行距、段后 0，行高接近原 PDF。 */
        spacing: tight ? { line: 240, before: 0, after: 0 } : { line: 276, before: 0, after: 60 },
        indent: b.indent ? { firstLine: Math.round(b.indent * TWIP_PER_PT) } : undefined
      };
      if (b.type === 'heading') {
        o.heading = headingStyle(b.level);
        o.spacing = { before: 180, after: 80, line: 276 };
        o.indent = undefined;
      }
      if (b.list) {
        o.bullet = b.list.ordered ? undefined : { level: b.list.level || 0 };
        o.numbering = b.list.ordered ? { reference: 'ly-numbering', level: b.list.level || 0 } : undefined;
      }
      if (b.quote) o.indent = { left: 400, firstLine: 0 };
      return new Paragraph(o);
    }

    function cellOf(cell, widths) {
      const blocks = (cell.blocks && cell.blocks.length) ? cell.blocks : [{
        type: 'paragraph', runs: cell.runs || [{ t: cell.text || '' }], align: cell.align, size: cell.size
      }];
      const children = [];
      for (const cb of blocks) {
        if (cb.type === 'image') {
          const a = assets[cb.assetId];
          if (a && a.dataUrl) children.push(imagePara(a, cb.w || a.w, cb.h || a.h, 'center'));
          if (cb.caption) children.push(new Paragraph({
            children: [new TextRun({ text: cb.caption, size: Math.round((bodySize - 1.5) * 2) })],
            alignment: AlignmentType.CENTER
          }));
          continue;
        }
        /* 表格内字号封顶 9pt：PDF 表格通常比正文小一号，按正文 10~11pt 排
         * 会让表头折行（"Id.exp/osure"、"Egger_interc/ept"），行高也偏大。 */
        const cellSize = Math.min(cb.size || cell.size || bodySize, 9);
        const cc = Object.assign({}, cb, {
          size: cellSize,
          runs: (cb.runs || []).map(function (r) {
            return Object.assign({}, r, { size: Math.min(r.size || cellSize, 9) });
          })
        });
        if (opts.bilingual && cb.o && String(cb.o).trim() && String(cb.o).trim() !== String(cb.text || '').trim()) {
          children.push(paraOf({
            type: 'paragraph', runs: [{ t: String(cb.o), i: true, color: '6B7280', size: cellSize }], align: cb.align
          }, cellSize, true));
        }
        children.push(paraOf(cc, cellSize, true));
      }
      if (!children.length) children.push(new Paragraph({ children: [new TextRun({ text: '' })] }));
      const o = {
        children,
        columnSpan: cell.colspan > 1 ? cell.colspan : undefined,
        rowSpan: cell.rowspan > 1 ? cell.rowspan : undefined,
        verticalAlign: VerticalAlign.CENTER,
        margins: { top: 20, bottom: 20, left: 70, right: 70 },
        shading: (cell.header) ? { type: ShadingType.CLEAR, fill: 'F2F2F2' } : undefined
      };
      return new TableCell(o);
    }

    function imagePara(asset, w, h, align) {
      let widthPt = w || asset.w || 300;
      let heightPt = h || asset.h || (widthPt * 0.75);
      /* 版心里量出来的尺寸是 pt，而 ImageRun 的 transformation 用的是 px（96dpi）：
       * 不换算会整整小一圈（1pt 被当成 1px，缩成 3/4）。 */
      const maxPt = Math.max(40, pageW - m[0] - m[2]);
      if (widthPt > maxPt) {
        const k = maxPt / widthPt;
        widthPt = maxPt;
        heightPt = heightPt * k;
      }
      if (!(heightPt > 0)) heightPt = widthPt * 0.75;
      let data = null;
      const mData = /^data:([^;]+);base64,(.*)$/s.exec(asset.dataUrl || '');
      if (mData) {
        const bin = (typeof atob === 'function') ? atob(mData[2]) : Buffer.from(mData[2], 'base64').toString('binary');
        data = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
      }
      if (!data) return new Paragraph({ children: [new TextRun({ text: asset.alt || '' })] });
      return new Paragraph({
        children: [new ImageRun({
          data,
          transformation: {
            width: Math.max(1, Math.round(widthPt * 4 / 3)),
            height: Math.max(1, Math.round(heightPt * 4 / 3))
          }
        })],
        alignment: ALIGN[(align || 'center').toLowerCase()]
      });
    }

    /* 节属性：Word 的栏数由「节」控制。所有节都用 continuous（连续分节），
     * 否则每个分栏容器都会另起一页，8 页的 PDF 会被撑成 20 多页。 */
    const pageProps = {
      size: { width: Math.round(pageW * TWIP_PER_PT), height: Math.round(pageH * TWIP_PER_PT) },
      margin: {
        top: Math.round(m[1] * TWIP_PER_PT), right: Math.round(m[2] * TWIP_PER_PT),
        bottom: Math.round(m[3] * TWIP_PER_PT), left: Math.round(m[0] * TWIP_PER_PT)
      }
    };
    /* 期刊首页常有一块"贴纸边的窄侧栏"（MDPI 的 Review/Copyright、Frontiers 的
     * EDITED BY…），它的左缘比正文版心更靠左。如果把这个分栏容器放进"正文版心"
     * 里，整条侧栏就被往右推了 130pt（用户看到：首页的"综述"跟着正文一起缩进）。
     * 解法：给这种容器单独指定节的左右页边距，等于把整节版心扩到容器自身的范围。 */
    const frameProps = (left, right) => {
      if (left == null || right == null) return null;
      if (!(left < m[0] - 6)) return null;                 // 不比正文更靠左就不用改
      if (right > pageW - 6) return null;
      return {
        size: pageProps.size,
        margin: {
          top: Math.round(m[1] * TWIP_PER_PT), bottom: Math.round(m[3] * TWIP_PER_PT),
          left: Math.round(Math.max(6, left) * TWIP_PER_PT),
          right: Math.round(Math.max(6, pageW - right) * TWIP_PER_PT)
        }
      };
    };
    /* 页眉/页脚：PDF 的页眉横线、期刊跑页、页码属于"版面装饰"，
     * 在文字层里没有结构，还原不到正文里；但它们的**文字**是跨页重复出现的，
     * 能认出来（pdf-extract 的 collectHeaderFooter），于是放进真正的 Word 页眉，
     * 并在页眉下沿画一条分隔线（模仿期刊页眉横线），页脚放自动页码。 */
    const hf = (opts.keepHeaderFooter === false) ? { header: [], footer: [] }
      : ((ir.meta && ir.meta.headerFooter) || { header: [], footer: [] });

    /* 页眉页脚的横线要"通页"（原文从纸左约 36pt 画到纸右约 560pt），
     * 但 Word 的页眉/页脚段落默认只占"正文版心"宽度。于是给这两类段落加**负缩进**，
     * 把它们的段落盒撑到纸边；右制表位也按纸宽位置算。
     * 这两个是独立的 header/footer story，**不会挤动正文**（正文版心仍由 pageProps
     * 的 margin 决定），变化的只有引文/DOI/页码这些字本身的水平位置 —— 而按原文
     * 它们本来就贴在纸边，所以这正是要的效果。 */
    const edge = Math.max(12, Math.round(pageW * 0.06));
    const bleedL = Math.max(0, Math.round(((m[0] || 0) - edge) * TWIP_PER_PT));
    const bleedR = Math.max(0, Math.round(((m[2] || 0) - edge) * TWIP_PER_PT));
    const hfIndent = { left: -bleedL, right: -bleedR };
    /* 右制表位：从"左页边距"量起，落在纸右边（负缩进之后段落盒右边界） */
    const rightTabTw = Math.max(2000, Math.round((pageW - edge - (m[0] || 0)) * TWIP_PER_PT));

    const makeHeader = () => {
      const lines = (hf.header || []).slice(0, 3);
      if (!lines.length) return undefined;
      return new Header({
        children: lines.map((t, i) => new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { after: 0 },
          indent: hfIndent,
          border: (i === lines.length - 1)
            ? { bottom: { style: BorderStyle.SINGLE, size: 6, color: '808080', space: 1 } }
            : undefined,
          children: [new TextRun({ text: String(t), size: Math.round(8 * 2), color: '666666' })]
        }))
      });
    };
    /* 页脚：原 PDF 的页脚（期刊名 + 卷期 + DOI）保留在真正的 Word 页脚里，
     * 并在其上沿画一条分隔线、左右分列 —— 即用户画的"原文横线和文字位置"。
     * 页码另起一行居中。 */
    const makeFooter = () => {
      /* 左右顺序按原文：期刊引文在左、DOI/网址在右（DOI 一定靠右）*/
      const lines = (hf.footer || []).slice(0, 2).map(x => String(x))
        .sort((a, b) => (/doi\.org|https?:/i.test(a) ? 1 : 0) - (/doi\.org|https?:/i.test(b) ? 1 : 0));
      const kids = [];
      if (lines.length) {
        const runs = [];
        lines.forEach((t, i) => {
          if (i) runs.push(new TextRun({ children: [new Tab()], size: Math.round(8 * 2) }));
          runs.push(new TextRun({ text: t, size: Math.round(8 * 2), color: '666666' }));
        });
        /* 右制表位要落在"纸右边"（配合 hfIndent 的负缩进）：
         * 原来写死 9000 twips 或按正文宽度算，DOI 会被裁掉半截。 */
        kids.push(new Paragraph({
          tabStops: [{ type: TabStopType.RIGHT, position: rightTabTw }],
          spacing: { before: 0, after: 0 },
          indent: hfIndent,
          border: { top: { style: BorderStyle.SINGLE, size: 6, color: '808080', space: 4 } },
          children: (typeof Tab === 'function')
            ? runs
            : [new TextRun({ text: lines.join('    '), size: Math.round(8 * 2), color: '666666' })]
        }));
      }
      kids.push(new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: lines.length ? 60 : 0, after: 0 },
        indent: hfIndent,
        children: [
          new TextRun({ text: '第 ', size: Math.round(9 * 2), color: '666666' }),
          new TextRun({ children: [PageNumber.CURRENT], size: Math.round(9 * 2), color: '666666' }),
          new TextRun({ text: ' 页 / 共 ', size: Math.round(9 * 2), color: '666666' }),
          new TextRun({ children: [PageNumber.TOTAL_PAGES], size: Math.round(9 * 2), color: '666666' }),
          new TextRun({ text: ' 页', size: Math.round(9 * 2), color: '666666' })
        ]
      }));
      return new Footer({ children: kids });
    };

    /* 中文句子里残留的"半截英文"（PDF 换行把单词劈开时，模型往往只翻了两侧、
     * 把中间的碎片原样留下，例如「焦虑 iety/depr 抑郁」）。这里做最后一道清理：
     * 夹在中文与中文之间、只含拉丁字母和斜杠、长度 ≤14 的片段直接删掉。
     * 只删"两侧都是中文"的，所以 DNA、miRNA、PDK-PDC 这类正常英文不受影响。 */
    const stripOrphanLatin = (t) => String(t || '').replace(
      /([\u4e00-\u9fff])\s?[A-Za-z]{1,10}\/[A-Za-z]{1,10}\s?([\u4e00-\u9fff])/g,
      '$1$2');

    /* 各栏按"原 PDF 里各栏的实际宽度比例"还原。
     * 期刊首页经常是「左边窄元信息栏 + 右边宽正文栏」（Frontiers 约 3:7，
     * MDPI 边注约 2:8），等宽分栏会把比例完全改掉，于是"左右比例有欠缺"。
     * Word 里用 w:cols 的 w:col 子项写出每栏宽度（twips）。 */
    const colWeights = (weights, count) => {
      if (!weights || !weights.length || weights.length !== count) return null;
      const tot = weights.reduce((s, w) => s + (Number(w) > 0 ? Number(w) : 0), 0);
      if (!(tot > 0)) return null;
      const max = Math.max.apply(null, weights), min = Math.min.apply(null, weights);
      if (!(max > 0) || (max - min) / max < 0.08) return null;   // 几乎等宽就不用写死
      return weights.map(w => (Number(w) > 0 ? Number(w) : 1));
    };

    const sectionProps = (cols, weights) => {
      const props = { type: 'continuous', page: pageProps };
      if (cols >= 2) {
        const space = Math.round(12 * TWIP_PER_PT);
        const w = (Column ? colWeights(weights, cols) : null);
        if (w) {
          const total = Math.round(contentW * TWIP_PER_PT);
          const avail = Math.max(cols * 600, total - space * (cols - 1));
          const tot = w.reduce((s, x) => s + x, 0);
          props.column = {
            count: cols, space: space, separate: false, equalWidth: false,
            children: w.map(x => new Column({ width: Math.max(600, Math.round(avail * x / tot)) }))
          };
        } else {
          props.column = { count: cols, space: space, separate: false };
        }
      }
      const h = makeHeader();
      /* 注意：docx 库要求 headers/footers 挂在"节对象"顶层，
       * 放进 properties 里会被静默丢弃（生成的 docx 里连 header1.xml 都没有）。 */
      if (h) props.headers = { default: h };
      if (PageNumber) props.footers = { default: makeFooter() };
      return props;
    };

    let children = [];                  // 当前节的内容
    const sections = [];                // 按文档顺序排的节
    /* 原 PDF 的分页用"节分隔符"实现，不用空的 PageBreak 段落：
     * 段落式分页在双栏节之后会多顶出一张空白页（实测 2 页的论文变成 4 页，
     * 第 2 页整页空白）。改成"下一节从新页开始"，分页位置精确且不产生空页。 */
    let nextPagePending = false;
    /* 统一出口：把"节内容 + 页眉页脚"组装成 docx 的 section 对象 */
    const mkSection = (cols, kids, weights, frame) => {
      const props = sectionProps(cols, weights);
      /* 注意：把首页侧栏那种"贴纸边"的容器单独设成更宽的版心，会让它后面
       * 那些"通栏段落"落到另一节里，首页阅读顺序被打乱（实测：摘要续段跑到
       * 单位信息之后）。版心统一比侧栏那 130pt 的缩进更重要，所以这里默认关闭，
       * 保留容器自带的 left/right 供以后做"首页单独一版"的方案使用。 */
      const USE_FRAME = true;
      const fp = (USE_FRAME && frame) ? frameProps(frame.left, frame.right) : null;
      if (fp) props.page = fp;                       // 把这一节的版心扩到容器自身范围
      if (nextPagePending) { props.type = 'nextPage'; nextPagePending = false; }
      const sec = { properties: props, children: kids };
      if (props.headers) { sec.headers = props.headers; delete props.headers; }
      if (props.footers) { sec.footers = props.footers; delete props.footers; }
      return sec;
    };
    const flushSection = (cols) => {
      if (children.length) sections.push(mkSection(cols, children));
      children = [];
    };
    const collectorStack = [];          // 当前输出收集器（栈顶），空栈时写 children
    const cur = () => (collectorStack.length ? collectorStack[collectorStack.length - 1] : children);
    const emit = (b, inCell) => {
      if (b.type === 'hr') {
        cur().push(new Paragraph({
          children: [new TextRun({ text: '' })],
          border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: '999999' } }
        }));
        return;
      }
      if (b.type === 'pagebreak') {
        /* 先收尾当前节，再让"下一节"从新页开始（见 nextPagePending 注释） */
        flushSection(0);
        nextPagePending = true;
        return;
      }
      if (b.type === 'container') {
        /* 分栏还原：Word 的栏数由「节属性」控制，不能像段落那样直接输出。
         * 做法：把容器里各栏内容按顺序放进【独立的一节】，并给这一节设置
         * column.count = 栏数。这样 Word 打开后就是真正的双栏排版，
         * 而不是被拍平成单栏（原做法会让"排版不像原文"）。
         * 用收集器栈来保证嵌套结构（表格/图片）也进到正确的节里。 */
        const cols = (b.columns || []).filter(g => g && (g.blocks || []).length);
        /* 侧栏型容器（左窄右宽）改用「无边框 2 列表格」还原并排效果。
         * 为什么不用 Word 分栏：分栏属于"节"，内容一长就会跨页继续排双栏，
         * 第 2 页于是出现"左边一窄栏单位信息、右边正文"的怪相（用户实测）。
         * 表格只在本页占一行，行内单元格不会跑到下一页去分栏。 */
        const cw = cols.map(g => Number(g.width) || 0);
        const cMax = Math.max.apply(null, cw.concat([0]));
        const cMin = Math.min.apply(null, cw.concat([cMax || 1]));
        /* 判据：容器左边界明显在正文版心左侧（贴纸边），且两栏宽度差 1.6 倍以上
         * —— 这就是期刊首页那种"左侧元信息窄栏 + 右侧正文宽栏"。
         * 正文里普通的双栏容器（宽度接近或没有 left/right）仍走 Word 分栏，
         * 否则多栏长文会被塞进一个表格单元格里，跨不了页。 */
        const isSidebar = cols.length >= 2 && cMin > 0 && cMax / cMin >= 1.6
          && b.left != null && b.left < (m[0] || 0) - 20
          && Table && TableRow && TableCell;
        if (isSidebar) {
          const NONE = { style: BorderStyle.NONE, size: 0, color: 'auto' };
          /* 侧栏要"贴纸边"：正文版心左边距 165pt，而原文侧栏从 36pt 开始。
           * 用负的表格缩进把它往左顶出去，表格总宽按"纸宽 - 两侧 6%"算，
           * 这样首页才能像原文那样"窄栏 + 宽栏"而正文页仍保留宽左边距。 */
          const edge = Math.max(12, Math.round(pageW * 0.06));
          const bleed = Math.max(0, Math.round(((m[0] || 0) - edge) * TWIP_PER_PT));
          const total = Math.max(2000, Math.round((pageW - edge - edge) * TWIP_PER_PT));
          const sum = cw.reduce((a, x) => a + x, 0) || 1;
          const cells = cols.map((g, gi) => {
            const inner = [];
            collectorStack.push(inner);
            (g.blocks || []).forEach(cb => emit(cb));
            collectorStack.pop();
            return new TableCell({
              width: { size: Math.max(900, Math.round(total * cw[gi] / sum)), type: WidthType.DXA },
              borders: { top: NONE, bottom: NONE, left: NONE, right: NONE },
              margins: { top: 0, bottom: 0, left: 0, right: 140 },
              children: inner.length ? inner : [new Paragraph({ children: [new TextRun({ text: '' })] })]
            });
          });
          const tblOpts = {
            rows: [new TableRow({ children: cells, cantSplit: false })],
            width: { size: total, type: WidthType.DXA },
            borders: {
              top: NONE, bottom: NONE, left: NONE, right: NONE,
              insideHorizontal: NONE, insideVertical: NONE
            }
          };
          if (bleed) tblOpts.indent = { size: -bleed, type: WidthType.DXA };
          cur().push(new Table(tblOpts));
          return;
        }
        if (cols.length >= 2) {
          const inner = [];
          collectorStack.push(inner);
          cols.forEach((g, gi) => {
            (g.blocks || []).forEach(cb => emit(cb));
            /* 栏与栏之间必须显式分栏：Word 的连续分节是"装满一栏再换下一栏"，
             * 不打断的话上一栏的剩余内容会接着写到下一栏顶部，把两栏内容搅在一起
             * （真实故障：侧栏的标题/作者被挤到左栏底部，正文却从右栏中间开始）。 */
            if (gi < cols.length - 1 && ColumnBreak) {
              inner.push(new Paragraph({ children: [new ColumnBreak()] }));
            }
          });
          collectorStack.pop();
          if (inner.length) {
            flushSection(0);                 // 容器之前的内容先收进上一节（保证文档顺序）
            sections.push(mkSection(cols.length, inner, cols.map(g => g.width), { left: b.left, right: b.right }));
          }
          return;
        }
        (b.columns || []).forEach(g => (g.blocks || []).forEach(cb => emit(cb)));
        return;
      }
      if (b.type === 'code') {
        cur().push(new Paragraph({
          children: [new TextRun({ text: b.text || '', font: 'Consolas', size: Math.round((bodySize - 1) * 2) })],
          shading: { type: ShadingType.CLEAR, fill: 'F6F8FA' }
        }));
        return;
      }
      if (b.type === 'image') {
        const a = assets[b.assetId];
        if (a) cur().push(imagePara(a, b.w, b.h, b.align || 'center'));
        if (b.caption) cur().push(new Paragraph({
          children: [new TextRun({ text: b.caption, size: Math.round(Math.max(8, bodySize - 1.5) * 2) })],
          alignment: AlignmentType.CENTER,
          spacing: { after: 120 }
        }));
        return;
      }
      if (b.type === 'table') {
        const maxCols = Math.max(1, ...(b.rows || []).map(r => r.length));
        const weights = new Array(maxCols).fill(1);
        (b.rows || []).forEach(row => row.forEach((c, i) => {
          if (!c) return;
          const len = Math.min(60, core.charCount((c.text || '').replace(/\s/g, '')));
          if (len > weights[i]) weights[i] = len;
        }));
        const tot = weights.reduce((a, b2) => a + b2, 0) || 1;
        /* 有 PDF 几何列宽就用它（翻译前后列宽不变，最贴近原版式）；
         * 没有时才退回"按最长单元格文字"分配。 */
        let widths;
        if (b.colWidths && b.colWidths.length === maxCols) {
          const t2 = b.colWidths.reduce(function (a, b2) { return a + (b2 > 0 ? b2 : 0); }, 0);
          widths = b.colWidths.map(function (w) {
            return Math.max(500, Math.round(contentW * (w > 0 ? w : 1) / (t2 || 1) * TWIP_PER_PT));
          });
        } else {
          widths = weights.map(w => Math.max(600, Math.round(contentW * w / tot * TWIP_PER_PT)));
        }
        /* 首行设为"标题行"（w:tblHeader）：表格跨页时 Word 会自动重复表头，
         * 否则第 2 页起只剩数据行，读者不知道每列是什么。 */
        const rows = (b.rows || []).map((row, ri) => new TableRow({
          children: row.map(c => cellOf(c || { text: '' }, widths)),
          tableHeader: ri === 0
        }));
        cur().push(new Table({
          rows,
          width: { size: widths.reduce(function (a, b2) { return a + b2; }, 0), type: WidthType.DXA },
          columnWidths: widths,
          borders: {
            top: { style: BorderStyle.SINGLE, size: 4, color: '888888' },
            bottom: { style: BorderStyle.SINGLE, size: 4, color: '888888' },
            left: { style: BorderStyle.SINGLE, size: 4, color: '888888' },
            right: { style: BorderStyle.SINGLE, size: 4, color: '888888' },
            insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: '888888' },
            insideVertical: { style: BorderStyle.SINGLE, size: 4, color: '888888' }
          }
        }));
        cur().push(new Paragraph({ children: [new TextRun({ text: '' })], spacing: { after: 0 } }));
        return;
      }
      /* 上下对照模式：原文一段在上、译文一段在下（每条 blocks 配一对）。
       * 原文用灰色斜体、紧跟译文段之后，读者核对时能一眼分清哪段是哪段。 */
      if (opts.bilingual && b.o && String(b.o).trim() && String(b.o).trim() !== String(b.text || '').trim()) {
        cur().push(paraOf({
          type: 'paragraph',
          runs: [{ t: String(b.o), i: true, color: '6B7280', size: b.size }],
          align: b.align
        }, bodySize));
      }
      cur().push(paraOf(b, bodySize));
    };
    /* 只有"首页那种左窄右宽"的容器才用表格并排（侧栏贴纸边、不跨页）。
     * 正文里的双栏仍然用 Word 分栏（w:cols），否则多栏内容会挤在一个单元格里。 */
    let topIndex = -1;
    for (const b of ir.blocks) { topIndex++; emit(b); }
    if (!children.length) children.push(new Paragraph({ children: [new TextRun({ text: '（空文档）' })] }));

    /**
     * 组装 sections：
     *   · 主内容放第一节
     *   · 每个"分栏容器"单独一节，并设置 column.count = 栏数
     *     → Word 里就是真正的双栏，而不是被拍平的单栏
     */
    flushSection(0);

    const doc = new Document({
      creator: '灵译',
      title: ir.meta.title || opts.fileName || '灵译译文',
      description: '由灵译生成 · 保留原文档版式',
      numbering: {
        config: [{
          reference: 'ly-numbering',
          levels: [
            { level: 0, format: 'decimal', text: '%1.', alignment: AlignmentType.START },
            { level: 1, format: 'lowerLetter', text: '%2)', alignment: AlignmentType.START },
            { level: 2, format: 'lowerRoman', text: '%3.', alignment: AlignmentType.START }
          ]
        }]
      },
      sections: sections
    });

    return Packer.toBlob(doc).then(blob => ({ blob, filename: (opts.fileName || 'translated') + '.docx' }));
  }

  return { renderDocx };
});
