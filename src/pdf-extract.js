/* ============================================================================
 * 灵译 · PDF 结构抽取 (pdf-extract.js)
 * ----------------------------------------------------------------------------
 * 不再把 PDF 压成一行行纯文本！而是还原出：
 *   · 分栏（单栏/双栏/通栏标题）与阅读顺序
 *   · 每个段落的字号、加粗、对齐、首行缩进
 *   · 表格（列数、单元格、合并）
 *   · 页码/页眉页脚过滤
 * 依赖 pdf.js（pdfjsLib）。
 * © 2026 灵译 LingYi · 个人使用免费，商业使用需授权（见 LICENSE）
 * ========================================================================== */
(function (root, factory) {
  const core = (typeof module === 'object' && module.exports) ? require('./core.js') : root.LingyiCore;
  const layout = (typeof module === 'object' && module.exports) ? require('./layout.js') : root.LingyiLayout;
  const mod = factory(core, layout);
  if (typeof module === 'object' && module.exports) module.exports = mod;
  root.LingyiPdfExtract = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (core, layout) {
  'use strict';

  /* ------------------------------------------------------------ 字体样式推断 */

  function inferStyle(fontName, size, bodySize) {
    const f = String(fontName || '');
    const r = { size: Math.round(size * 10) / 10 };
    if (/bold|black|heavy|semibold|demibold|-bd\b|[,+]B(?![a-z])/i.test(f)) r.b = true;
    if (/italic|oblique|-it\b/i.test(f)) r.i = true;
    if (/mono|courier|consol|typewriter|menlo/i.test(f)) r.mono = true;
    if (/serif|times|georgia|song|ming|garamond|book/i.test(f) && !/sans/i.test(f)) r.serif = true;
    return r;
  }

  function fontsCompat(fontName) {
    // pdf.js 常用 FontName 形如 "ABCDEF+Times-Bold"，去掉子集前缀
    return String(fontName || '').replace(/^[A-Z]{6}\+/, '');
  }

  /**
   * 去掉"重复文字层"：不少 PDF（尤其是经过 OCR/二次排版的）会在同一位置放两层文字
   * （一层可见正文，一层不可见的检索层）。这里按位置聚类后保留信息量最大的那一层，
   * 否则会出现"中国优生X与I遗EY传，杂OU志YA"这种交错乱码。
   */
  function dedupeTextLayers(items) {
    if (items.length < 4) return items;
    const sorted = items.slice().sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0));
    const used = new Array(sorted.length).fill(false);
    const out = [];
    const cjkCount = s => (String(s).match(/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/g) || []).length;
    for (let i = 0; i < sorted.length; i++) {
      if (used[i]) continue;
      const a = sorted[i];
      const group = [a];
      used[i] = true;
      const tol = Math.max(2.5, (a.size || 10) * 0.6);
      for (let j = i + 1; j < sorted.length; j++) {
        if (used[j]) continue;
        const b = sorted[j];
        if (b.y0 - a.y0 > tol) break;                       // 已越过同一行
        const xOverlap = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
        const union = Math.max(a.x1, b.x1) - Math.min(a.x0, b.x0);
        const overlapping = xOverlap > 1 && union > 0 && xOverlap / union > 0.45;
        const nearLeft = Math.abs(a.x0 - b.x0) < Math.max(3, (a.size || 10) * 0.5);
        if (overlapping || nearLeft) { group.push(b); used[j] = true; }
      }
      if (group.length === 1) { out.push(a); continue; }
      group.sort((p, q) => {                                 // 同一位置多层：留信息量最大的
        const cq = cjkCount(q.str), cp = cjkCount(p.str);
        if (cq !== cp) return cq - cp;
        if (q.str.length !== p.str.length) return q.str.length - p.str.length;
        return (q.size || 0) - (p.size || 0);
      });
      out.push(group[0]);
    }
    return out.sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0));
  }

  /* ---------------------------------------------------------- 单个片段的构造 */

  function makeItem(textContentItem, styles) {
    const tr = textContentItem.transform || [1, 0, 0, 1, 0, 0];
    const fontName = (styles && styles[textContentItem.fontName] && styles[textContentItem.fontName].fontFamily) || textContentItem.fontName || '';
    // 字号：优先用 transform 的缩放（pdf.js 习惯），回退到 height
    const scale = Math.hypot(tr[2], tr[3]) || Math.abs(tr[3]) || 1;
    const size = scale > 0.01 ? scale : (Math.abs(textContentItem.height) || 10);
    const h = textContentItem.height != null ? Math.abs(textContentItem.height) : size;
    // pdf.js 的 transform[5] 是"基线 y"，且 y 轴向上；统一翻成屏幕坐标（y 轴向下）
    const baseline = textContentItem.pageHeight != null ? (textContentItem.pageHeight - tr[5]) : tr[5];    // 宽度：pdf.js 的 item.width 已经包含了变换后的缩放
    let w = textContentItem.width;
    if (w == null || !isFinite(w)) w = size * 0.5 * String(textContentItem.str || '').length;
    return {
      str: textContentItem.str == null ? '' : String(textContentItem.str),
      x0: tr[4],
      y0: baseline - (h || size) * 0.25,
      x1: tr[4] + Math.abs(w),
      y1: baseline + (h || size) * 0.85,
      size: size,
      /* 这一行的书写角度（弧度）：0 = 水平。整页旋转的表格（横版表印在竖版纸上）
       * 靠它认出来，正常页面的值恒为 0。 */
      rot: Math.atan2(tr[1], tr[0]),
      font: fontsCompat(fontName),
      hasEOL: !!textContentItem.hasEOL,
      dir: textContentItem.dir || 'ltr'
    };
  }

  /** 页面里"被旋转着写"的文字占比（0..1）。 */
  function rotatedShare(items) {
    if (!items || !items.length) return 0;
    let n = 0;
    for (const it of items) {
      const a = Math.abs(it.rot || 0);
      if (a > 0.7 && a < 2.45) n++;          // 40°~140°：明显不是水平行
    }
    return n / items.length;
  }

  /**
   * 整页旋转的页（横版大表印在竖版纸上）→ 一个覆盖全部文字的图片区。
   * 坐标口径与 detectFigureZones 一致：x0/x1 为页宽方向，y0/y1 为 PDF 用户空间
   * （y 轴向上），同时给出 y0down/y1down 方便诊断。
   */
  function wholePageZone(items, pgW, pgH) {
    if (!items || !items.length) return null;
    let x0 = Infinity, x1 = -Infinity, yb = Infinity, yt = -Infinity;
    for (const it of items) {
      if (it.x0 < x0) x0 = it.x0;
      if (it.x1 > x1) x1 = it.x1;
      if (it.y0 < yb) yb = it.y0;
      if (it.y1 > yt) yt = it.y1;
    }
    if (!isFinite(x0) || !isFinite(yb)) return null;
    /* 旋转文字的 x 边界会偏（pdf.js 的旋转项 x0 贴着基线算），整页出图时
     * 少了这点余量，最左边一列会被切掉半个字（实测 "Table 1" 变 "ble 1"）。 */
    const pad = 22;
    x0 = Math.max(0, x0 - pad); x1 = Math.min(pgW, x1 + pad);
    yb = Math.max(0, yb - pad); yt = Math.min(pgH, yt + pad);
    if (x1 - x0 < 40 || yt - yb < 40) return null;
    return {
      kind: 'vector', x0: x0, x1: x1, y0: yb, y1: yt,
      y0down: pgH - yt, y1down: pgH - yb,
      lineCount: 0, graphic: 0, items: [], itemSet: new Set(), whole: true
    };
  }

  /**
   * 坐标系归一化：有些 PDF 的正文在 Form XObject 中，带有额外的变换矩阵，
   * 抽出来的坐标会跑到页外。这里用"仿射拟合"把它映射回页面坐标。
   */
  function normalizePageCoords(items, pageW, pageH) {
    if (!items.length) return items;
    const xs = items.map(i => i.x0), ys = items.map(i => i.y0);
    const xr = [Math.min(...xs), Math.max(...xs)];
    const yr = [Math.min(...ys), Math.max(...ys)];
    const xSpan = xr[1] - xr[0], ySpan = yr[1] - yr[0];
    const outOfRange = xr[0] < -2 || yr[0] < -2 ||
      xr[1] > pageW * 1.05 || yr[1] > pageH * 1.05;
    const scaleMismatch = (xSpan > pageW * 1.1 && xSpan > 40) || (ySpan > pageH * 1.1 && ySpan > 40);
    if (!outOfRange && !scaleMismatch) return items;
    // 目标：左右留 6%，上下留 5%
    const tx0 = pageW * 0.06, tx1 = pageW * 0.94;
    const ty0 = pageH * 0.95, ty1 = pageH * 0.05;   // y 轴向下
    const sx = xSpan > 1 ? (tx1 - tx0) / xSpan : 1;
    const sy = ySpan > 1 ? (ty0 - ty1) / ySpan : 1;
    const s = Math.min(sx, sy);
    return items.map(it => {
      const x = tx0 + (it.x0 - xr[0]) * s;          // 新左边界
      const y = ty0 - (it.y0 - yr[0]) * s;          // 新基线（y 向下）
      const w = (it.x1 - it.x0) * s;
      const h = (it.y1 - it.y0) * s;
      return Object.assign({}, it, {
        x0: x, x1: x + w,
        y0: y - h * 0.65, y1: y + h * 0.35,
        size: it.size * s
      });
    });
  }

  /* ------------------------------------------------------------ 页眉页脚过滤 */

  /**
   * 跨页重复文字检测：学术 PDF 的页眉/页脚（期刊名、卷期页码、DOI、
   * "Downloaded from…"、Creative Commons 声明）会在多页重复出现。
   * 这是比"位置 + 字号"更可靠的判据，能抓出位置/字号都像正文的页脚。
   * @param {Array} pages [{ number, items }]
   * @param {number} minPages 至少出现在几页才算"重复"（默认 3）
   * @returns {Set<string>} 需要丢弃的规范化文本
   */
  /**
   * 把同一行上的文字项拼成"整行文本"，并剔掉纯数字/纯符号的项。
   * 为什么：期刊页眉常把页码排在期刊名同一行，页码落进同一个 y 分箱后
   * 页面之间会时而合并、时而分开（相差 0.5pt 就变一个键），
   * 于是"期刊名"在所有页上都不足 minPages 次 → 页眉认不出来。
   * 剔掉页码后各页的键就一致了。
   */
  function lineKeyText(items) {
    const arr = items.slice().sort((a, b) => a.x0 - b.x0);
    const keep = arr.filter(it => /[A-Za-z\u4e00-\u9fff]/.test(String(it.str || '')));
    const pick = keep.length ? keep : arr;
    return pick.map(i => i.str).join('');
  }

  function findRepeatedTexts(pages, minPages, o) {
    const min = minPages || 3;
    const band = (o && o.band != null) ? o.band : 0.15;
    if (!pages || pages.length < min) return new Set();
    const norm = t => String(t || '').replace(/\s+/g, ' ').replace(/\d+/g, '#').trim().toLowerCase();
    const counter = new Map();
    for (const pg of pages) {
      const H = pg.height || 842;
      const seen = new Set();                       // 同一页内只算一次
      /* 先把每页的文字项按行粗分：这里只关心"整行文本" */
      const byLine = new Map();
      for (const it of (pg.items || [])) {
        /* 【安全约束】只统计页面上/下"页边带"内的行。
         * 否则"每页都相同的正文"（重复表头、模板化句子）会被误删。 */
        if (!inBand(it, H, band)) continue;
        const key = Math.round(it.y0 / 4);
        if (!byLine.has(key)) byLine.set(key, []);
        byLine.get(key).push(it);
      }
      for (const arr of byLine.values()) {
        const k = norm(lineKeyText(arr));
        if (k.length < 6) continue;                 // 太短的不算（避免"1""2"误判）
        if (seen.has(k)) continue;
        seen.add(k);
        counter.set(k, (counter.get(k) || 0) + 1);
      }
    }
    const out = new Set();
    for (const [k, n] of counter) if (n >= min) out.add(k);
    return out;
  }

  /**
   * 页边区域过滤 + 跨页重复文字过滤。
   * 原实现只丢"上下 8.5% 且（字号偏小 或 纯数字）"，太保守：
   * 期刊的页脚（卷期页码、DOI、版权声明）常常字号与正文接近，会漏进正文。
   */
  function filterMargins(items, pageH, pageW, opts) {
    const o = opts || {};
    /* 返回结构保持向后兼容：调用方按 .items 使用 */
    if (items.length < 8) return { items: items, headerLine: null, footerLine: null, dropped: 0 };
    const sorted = items.slice().sort((a, b) => a.y0 - b.y0);
    const topBand = o.topBand || 0.10;              // 上边 10%
    const bottomBand = o.bottomBand || 0.10;        // 下边 10%
    const topItems = sorted.filter(it => it.y0 < pageH * topBand);
    const bottomItems = sorted.filter(it => it.y0 > pageH * (1 - bottomBand));
    const bodySizes = sorted.map(it => it.size).sort((a, b) => a - b);
    const med = bodySizes[Math.floor(bodySizes.length / 2)] || 10;

    const drop = new Set();
    /* 上/下区域内：字号明显小、纯数字、或极短（页码/页眉标记）→ 丢弃 */
    for (const it of topItems.concat(bottomItems)) {
      const t = String(it.str || '').trim();
      if (it.size <= med * 0.95) { drop.add(it); continue; }
      if (/^\d{1,4}$/.test(t)) { drop.add(it); continue; }
      if (t.length <= 2 && /^[\d\W]+$/.test(t)) { drop.add(it); continue; }
    }
    return {
      items: items.filter(it => !drop.has(it)),
      dropped: drop.size,
      medianSize: med
    };
  }

  /** 文字对象是否落在页面上/下页边带内（y 轴向下） */
  function inBand(it, pageH, band) {
    const y = it.y0;
    if (typeof y !== 'number') return false;
    return y < pageH * band || y > pageH * (1 - band);
  }

  /**
   * 从"跨页重复文字"里还原页眉/页脚，供 Word 生成真正的页眉页脚。
   * 与 findRepeatedTexts 用同一套规范化键，但返回**原始文字**（保留数字），
   * 并按纵向位置分到 header / footer。
   * @returns {{header: string[], footer: string[]}}
   */
  function collectHeaderFooter(pages, repeated, o) {
    const band = (o && o.band != null) ? o.band : 0.15;
    const maxEach = (o && o.maxEach) || 3;
    /* 纯页码串：这些不当作页眉页脚文字（页脚页码由渲染器按 Word 域生成） */
    const PAGE_NO_RE = /^(?:page\s*\d+\s*(?:of|\/)\s*\d+|第\s*\d+\s*页(?:\s*\/?\s*共\s*\d+\s*页)?|\d+\s*\/\s*\d+)$/i;
    /* 一行里多个文字块拼成整行。PDF 的文字块常常吃掉词间空格（"Wan"+"et al."
     * 直接拼成 "Wanet al."），所以要按几何间距补空格，不能一律 join('')。 */
    const joinLine = (arr) => {
      let out = '', prev = null;
      for (const it of arr.slice().sort((a, b) => a.x0 - b.x0)) {
        const t = String(it.str || '');
        if (!t.trim()) continue;
        if (prev && !/\s$/.test(out) && !/^\s/.test(t)) {
          const sz = it.size || prev.size || 10;
          const gap = it.x0 - prev.x1;
          if (gap > sz * 0.18) out += ' ';
        }
        out += t;
        prev = it;
      }
      return out.replace(/[ \t]+/g, ' ').trim();
    };
    const found = new Map();                     // key -> { text, top }
    if (!repeated || !repeated.size) return { header: [], footer: [] };
    const norm = t => String(t || '').replace(/\s+/g, ' ').replace(/\d+/g, '#').trim().toLowerCase();
    for (const pg of (pages || [])) {
      const H = pg.height || 842;
      const byLine = new Map();
      for (const it of (pg.items || [])) {
        if (!inBand(it, H, band)) continue;
        const key = Math.round(it.y0 / 4);
        if (!byLine.has(key)) byLine.set(key, []);
        byLine.get(key).push(it);
      }
      for (const arr of byLine.values()) {
        const items = arr.slice().sort((a, b) => a.x0 - b.x0);
        const rawText = lineKeyText(items);
        /* 页码（纯数字/纯符号）经常和页眉跑页排在同一行，混进来会变成
         * "2308Journal of ..."。先把它剔掉，再拼页眉文字。 */
        /* 页码串（"Page 5 of 10"、"第 5 页 / 共 10 页"）虽然带字母，但它是页码，
         * 我们自己会生成"第 N 页"，留在页眉里只会变成"…ResearchPage 5 of 10"。 */
        const isPageNo = (t) => PAGE_NO_RE.test(String(t || '').trim());
        const keep = items.filter(it => /[A-Za-z\u4e00-\u9fff]/.test(String(it.str || '')) && !isPageNo(it.str));
        const pick = keep.length ? keep : items;
        const text = joinLine(pick);
        const k = norm(text), kRaw = norm(rawText);
        if (k.length < 6 || !(repeated.has(k) || repeated.has(kRaw))) continue;
        /* 页码（"2 of 30"、"第 2 页 / 共 36 页"、"Page 3 of 9"）归一化后只剩
         * "# of #"，跨页完全"重复"，会被误当成页眉。要求至少一个 3 字以上的词。 */
        if (!/[a-z\u4e00-\u9fff]{3,}/i.test(k)) continue;
        if (found.has(k)) continue;              // 同一个页眉只收一次（取第一次出现的原样）
        /* y 轴方向随页而定：真实 pdf.js 的项是 y 轴向上（页顶 y 大），
         * 合成向量（带 pageHeight）是 y 轴向下。判"上半页"要跟着翻。 */
        const yUp = pg.yUp !== false;
        const top = yUp ? (items[0].y0 > H * 0.5) : (items[0].y0 < H * 0.5);
        /* 有些 PDF 的页面内容流自带翻转矩阵，同一条页脚在有的页落在页顶、有的页落在页底。
         * 此时"靠 y 判上下"会自相矛盾，改用内容判据：
         * 含 DOI / 有四位年份 / 较长 → 页脚（期刊引文行）；否则页眉（刊名）。 */
        const isFooterish = /doi\.org/i.test(text) || /\b(19|20)\d{2}\b/.test(text) || text.length > 30;
        found.set(k, { text: text, top: isFooterish ? false : true });
      }
    }
    const header = [], footer = [];
    for (const v of found.values()) (v.top ? header : footer).push(v.text);
    /* 第二遍：不看"是否跨页完全相同"，只看"位置在页边带 + 字号小于正文"，
     * 把各页页眉页脚带里的行收集起来，出现 ≥2 页就算页面家具。
     * 这样可以救回"Biomedicines 2026, 14, 259"这类每页都出现、但因为
     * 年份/卷期不同（或被拆成多个 run）而没进 repeated 集合的引文行。 */
    const seen = new Set();
    const edgeLines = new Map();                 // norm text -> { text, pages:Set, footerVotes, headerVotes }
    for (const pg of (pages || [])) {
      if (!pg || !pg.items || !pg.items.length) continue;
      const H2 = pg.height || 842;
      const yUp2 = pg.yUp !== false;
      const body = pg.bodySize || 10;
      const byLine = new Map();
      for (const it of pg.items) {
        const dTop = yUp2 ? (H2 - it.y1) : it.y0;
        const dBot = yUp2 ? it.y0 : (H2 - it.y1);
        const isTop = dTop < H2 * 0.06, isBot = dBot < H2 * 0.05;
        if (!isTop && !isBot) continue;
        if ((it.size || body) >= body * 0.95) continue;   // 小字号才算页眉页脚
        const key = Math.round(it.y0 / 4);
        if (!byLine.has(key)) byLine.set(key, { items: [], top: isTop });
        byLine.get(key).items.push(it);
      }
      const pgSeen = new Set();
      for (const g of byLine.values()) {
        const text = joinLine(g.items.filter(function (i) { return !PAGE_NO_RE.test(String(i.str || '').trim()); }));
        if (text.length < 4) continue;
        const k = norm(text);
        if (!edgeLines.has(k)) edgeLines.set(k, { text, pages: new Set(), f: 0, tp: 0 });
        const rec = edgeLines.get(k);
        if (!pgSeen.has(k)) { rec.pages.add(pg); pgSeen.add(k); }
        /* 内容判据优先于 y 判据（同一 PDF 里页脚可能出现在页顶）*/
        const footerish = /doi\.org/i.test(text) || /\b(19|20)\d{2}\b/.test(text);
        if (footerish) rec.f++; else rec.tp++;
        seen.add(k);
      }
    }
    for (const rec of edgeLines.values()) {
      if (rec.pages.size < 2) continue;
      if (!/[a-z\u4e00-\u9fff]{3,}/i.test(rec.text)) continue;   // 纯页码/符号不要
      if (found.has(norm(rec.text))) continue;
      const isFooter = rec.f >= rec.tp;
      (isFooter ? footer : header).push(rec.text);
    }
    /* 同一行既被认成页眉又被认成页脚时（有些 PDF 的页眉带年份、被内容判据判成页脚），
     * 两边都留着就会在 Word 里"页眉页脚各印一遍"。谁包含谁就只留长的那个，
     * 长的放页脚（页脚能容纳刊名 + 卷期 + DOI 这一整行）。 */
    /* 同一行被两遍检测各收一次（一遍带年份、一遍不带）时只留一份：短的那个是
     * 长那个的前缀、且剩下的只有数字/标点，就算重复（"Wan et al. … Research"
     * 与 "Wan et al. … Research (2026) 31:218"）。 */
    const isTruncOf = (a, b) => {
      if (!a || !b) return false;
      if (a === b) return true;
      if (a.length < b.length && b.indexOf(a) === 0) return !/[a-z\u4e00-\u9fff]/i.test(b.slice(a.length));
      return false;
    };
    /* 只在同一个列表内去重：页眉常是"期刊名"、页脚是"期刊名 卷期页"，
     * 两者前缀相同但都是原文里真实存在的两行，不能互相吃。 */
    const dedupeWithin = (arr) => {
      const out = [];
      for (const t of arr) {
        const k = norm(t);
        let dup = -1;
        for (let i = 0; i < out.length; i++) {
          if (isTruncOf(norm(out[i]), k) || isTruncOf(k, norm(out[i]))) { dup = i; break; }
        }
        if (dup < 0) { out.push(t); continue; }
        if (k.length > norm(out[dup]).length) out[dup] = t;   // 留更长的那一份
      }
      return out;
    };
    const hfH = dedupeWithin(header), hfF = dedupeWithin(footer);
    return {
      header: hfH.slice(0, maxEach),
      footer: hfF.slice(0, maxEach),
      furniture: seen                              // 供 dropRepeatedText 用：这些行不该留在正文里
    };
  }

  /** 按跨页重复文字丢弃（在 filterMargins 之后调用，作为第二道网） */
  function dropRepeatedText(items, repeated, o) {
    if (!repeated || !repeated.size) return { items: items, dropped: 0 };
    const band = (o && o.band != null) ? o.band : 0.15;
    const H = (o && o.pageHeight) || 842;
    const norm = t => String(t || '').replace(/\s+/g, ' ').replace(/\d+/g, '#').trim().toLowerCase();
    /* 按行分组后整行匹配：整行的规范化文本命中"重复集合"才丢，
       且只丢页边带内的行（安全约束，见 findRepeatedTexts 注释） */
    const byLine = new Map();
    for (const it of items) {
      const key = Math.round(it.y0 / 4);
      if (!byLine.has(key)) byLine.set(key, []);
      byLine.get(key).push(it);
    }
    const drop = new Set();
    const furniture = (o && o.furniture) || null;
    for (const arr of byLine.values()) {
      arr.sort((a, b) => a.x0 - b.x0);
      /* 只处理页边带内的行 */
      if (!inBand(arr[0], H, band)) continue;
      const k = norm(lineKeyText(arr));
      /* 命中跨页重复，或命中"页面家具"集合（页眉页脚带里出现过 ≥2 页的行）→ 丢 */
      const hit = (k.length >= 6 && repeated.has(k)) || (furniture && furniture.has(k));
      if (hit) for (const it of arr) drop.add(it);
    }
    return { items: items.filter(it => !drop.has(it)), dropped: drop.size };
  }

  /* -------------------------------------------------------------- 行 → 段落 */

  const PARA_END = /[。！？；.!?;:：]["'”’)\]]?$/;
  /* 摘要/关键词这类标签行：英文有词边界，中文没有，所以分开写 */
  const LABEL_LINE = /^\s*(?:keywords?|key\s*words|abstract|highlights?)\b/i;
  const LABEL_LINE_CN = /^\s*(?:关键词|关键字|摘要|引言|前言)\s*[:：]?/;
  const CJK_CHAR = /[\u2E80-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/;

  function linesToDocText(items) {
    return core.smartJoin(items.map(i => i.str));
  }

  /**
   * 把区域内的行合并成段落
   * @param {Array} lines layout.groupLines 的输出
   */
  /** 把"同一高度上被大空隙隔开"的文字拆成两行。
   *  期刊首页＝左窄栏（期刊名/收稿日期/许可信息）+ 右宽栏（标题/摘要），两栏文字
   *  常常在同一基线上、中间只隔十几 pt。groupLines 只按 y 归并，于是
   *  「Keywords: …species;」和侧栏的「Revised: 10 January 2026」被并成一行，
   *  译出来就是「…活性氧；修订日期：2026 年 1 月 10 日 DNA 损伤」这种串行。
   *  这里按水平空隙切断：空隙超过 3 个字宽就认为是两栏。 */
  function splitLinesByGaps(lines) {
    const out = [];
    for (const ln of lines) {
      const items = (ln.items || []).slice().sort((a, b) => a.x0 - b.x0);
      if (items.length < 2) { out.push(ln); continue; }
      const size = ln.size || 10;
      const minGap = Math.max(size * 3, 12);
      const parts = [];
      let seg = [items[0]];
      for (let i = 1; i < items.length; i++) {
        const prevX = Math.max.apply(null, seg.map(it => it.x1));
        if (items[i].x0 - prevX > minGap) { parts.push(seg); seg = [items[i]]; }
        else seg.push(items[i]);
      }
      parts.push(seg);
      if (parts.length <= 1) { out.push(ln); continue; }
      for (const p of parts) {
        out.push({
          items: p,
          y0: ln.y0, y1: ln.y1, size: ln.size,
          x0: Math.min.apply(null, p.map(it => it.x0)),
          x1: Math.max.apply(null, p.map(it => it.x1))
        });
      }
    }
    return out;
  }

  function linesToParagraphs(lines) {
    const paras = [];
    let cur = null;
    /* 本区域最左侧起点：用来判断"这一行是不是跑到侧栏去了"。
     * 只看"左移"且左移到区域最左边附近的情况 —— 居中的行每行起点都不同，
     * 不能用左右任一方向的跳变来判断（否则作者行会被拆成三行）。 */
    let leftMost = Infinity;
    for (const l of lines) for (const it of (l.items || [])) if (it.x0 < leftMost) leftMost = it.x0;
    if (!isFinite(leftMost)) leftMost = 0;
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      const text = core.normSpace(linesToDocText(ln.items));
      if (!text.trim()) continue;
      const leftEdge = Math.min(...ln.items.map(it => it.x0));
      const prev = i > 0 ? lines[i - 1] : null;
      const gap = prev ? (ln.y0 - prev.y1) : 0;
      const lineH = Math.max(1, ln.y1 - ln.y0);
      let newPara = false;
      if (!cur) newPara = true;
      else {
        // 竖向间距过大 → 新段落
        if (prev && gap > Math.max(lineH * 0.72, ln.size * 0.8)) newPara = true;
        // 上一行已句末 + 当前行有缩进 → 新段落
        if (prev) {
          const prevText = core.normSpace(linesToDocText(prev.items));
          const indent = leftEdge - Math.min(...prev.items.map(it => it.x0));
          if (PARA_END.test(prevText) && indent > ln.size * 0.6) newPara = true;
        }
        // 首行缩进（空两格）本身是段落起点
        if (leftEdge - cur.leftEdge > ln.size * 0.6) newPara = true;
        /* 起点大幅左移到区域最左边 → 跑进侧栏了（侧栏小字 vs 正文）。
         * 真实故障：「Revised: 10 January 2026」被并进「Keywords: …」，
         * 译出来是「…活性氧；修订日期：2026 年 1 月 10 日 DNA 损伤」；
         * 「License MDPI, Basel, Switzerland.」被并进「1. Introduction」。 */
        if (leftEdge < cur.leftEdge - ln.size * 4 && leftEdge < leftMost + ln.size * 12) newPara = true;
        // 字号突变（标题→正文）→ 新段落
        if (Math.abs(ln.size - cur.size) > Math.max(1.2, cur.size * 0.12)) newPara = true;
        /* "Keywords / Abstract / 摘要 / 关键词"这类标签行必须自成一段，
         * 否则会被并入上一段末尾（原文里它们是独立的一行块）。 */
        if (LABEL_LINE.test(text) || LABEL_LINE_CN.test(text)) newPara = true;
      }
      if (newPara) {
        cur = { lines: [ln], leftEdge: leftEdge, rightEdge: Math.max(...ln.items.map(it => it.x1)), size: ln.size, text: text };
        paras.push(cur);
      } else {
        cur.lines.push(ln);
        cur.text = joinParagraph(cur.text, text);
        cur.size = Math.max(cur.size, ln.size);
        cur.rightEdge = Math.max(cur.rightEdge, Math.max(...ln.items.map(it => it.x1)));
      }
    }
    return paras;

    function joinParagraph(a, b) {
      return core.smartJoin([a, b]);
    }
  }

  /* -------------------------------------------------- 段落续接（方案 B） */

  /** 段落结尾是不是"说完了"（句号/问号/叹号/分号/冒号/右括号）。
   *  注意：顿号「、」和逗号「，,」**不算**句末 —— 它们后面接的一定是同一句的
   *  延续，算成句末会把 "…distur" 和 "bance/insomnia…" 拆在两段里，
   *  后半截永远翻不出来（真实故障：译文里留着 "ance/inso"）。 */
  function endsSentence(t) {
    return /[.?!。！？;；:：]\s*[)）」』”"']?\s*$/.test(String(t || '').trim());
  }

  /** 下一段开头像不像"上一段没说完"：英文小写开头，或 xxx/yyy 这种断词碎片 */
  function looksContinuation(t) {
    const s = String(t || '').trim();
    if (!s) return false;
    if (/^[a-z]/.test(s)) return true;
    if (/^[a-z]{1,10}\/[a-z]/.test(s)) return true;
    return false;
  }

  function textOfBlock(b) {
    if (!b || b.type !== 'paragraph') return '';
    if (typeof core.runsToText === 'function') return core.normSpace(core.runsToText(b.runs || []));
    return core.normSpace((b.runs || []).map(r => r && r.t || '').join(''));
  }

  /**
   * 把"上一段没说完 + 下一段像续行"的两段并成一段（就地改写 blocks）。
   * 只处理相邻的两个 paragraph，遇到表格/图片/分页/容器一律停手，
   * 避免把正文和标题、表格标题粘在一起。
   */
  function mergeContinuationParagraphs(list) {
    const out = [];
    /* 跨页拼接时，中文译文常常在页尾留下一个连接词（"…提取数据，并"）
     * 或下一页直接接从句（"分歧通过讨论…"），硬拼成"并分歧"读不通。
     * 中文之间改用逗号衔接，并吃掉页尾的悬空连接词；西文仍走 smartJoin。 */
    const joinCont = (a, b) => {
      const x0 = String(a || '');
      const y0 = String(b || '');
      if (!/[\u4e00-\u9fa5]/.test(x0)) return core.smartJoin([x0, y0]);
      let x = x0.replace(/[\s，,、；;：:]+$/, '');
      const m = x.match(/(以及|并且|或者|并|和|与|及|或)$/);
      if (m && x.length > m[1].length) x = x.slice(0, -m[1].length);
      return x + '，' + y0.replace(/^[\s，,、]+/, '');
    };
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      const prev = out.length ? out[out.length - 1] : null;
      /* 上一块可能是"双栏容器"：真正接续的段落在它最后一栏里 */
      const prevTail = (x) => {
        if (!x) return null;
        if (x.type !== 'container') return x;
        const cols = x.columns || [];
        for (let c = cols.length - 1; c >= 0; c--) {
          const bs = (cols[c] && cols[c].blocks) || [];
          if (bs.length) return bs[bs.length - 1];
        }
        return null;
      };
      /* 跨页续段：期刊正文一句被分页切成两半时，下一页的第一段是以小写字母
       * 起头的半句（Nature 方法学那页就是 "…consultation with" ｜ "disagreements
       * resolved…"）。保留 pagebreak 会让这句话在页首孤零零地出现，读者接不上。
       * 只在"上一段没写完 + 下一段明显是续写"时跨一页合并，其它分页照旧。 */
      /* 下一页开头可能是"双栏容器"：真正的续段在容器第一栏的第一段里 */
      const firstLeaf = (c) => {
        if (!c) return null;
        if (c.type !== 'container') return { block: c, arr: null };
        for (const col of (c.columns || [])) {
          const bs = (col && col.blocks) || [];
          if (bs.length) return { block: bs[0], arr: bs };
        }
        return null;
      };
      const tail = prevTail(prev);
      const head = firstLeaf(list[i + 1]);
      if (b && b.type === 'pagebreak' && tail && tail.type === 'paragraph' &&
          !tail._sealed && tail.runs && !endsSentence(textOfBlock(tail)) &&
          head && head.block && head.block.type === 'paragraph' && head.block.runs &&
          (tail.size || 0) === (head.block.size || 0) &&
          looksContinuation(textOfBlock(head.block))) {
        tail.runs = [{ t: joinCont(textOfBlock(tail), textOfBlock(head.block)) }];
        if (head.arr) {
          head.arr.splice(head.arr.indexOf(head.block), 1);      // 从下一页容器里摘掉
          const host = list[i + 1];
          const empty = !((host && host.columns) || []).some(c => ((c && c.blocks) || []).length);
          if (empty) i++;
        } else {
          i++;
        }
        continue;                      // pagebreak 本身不输出
      }
      if (prev && prev.type === 'paragraph' && b && b.type === 'paragraph' &&
          !prev._sealed && prev.runs && b.runs &&
          (prev.size || 0) === (b.size || 0)) {
        const pt = textOfBlock(prev), bt = textOfBlock(b);
        if (pt && bt && !endsSentence(pt) && looksContinuation(bt)) {
          /* 行内样式跟着原段走：续段只是同一句的后半截，样式差异可忽略 */
          prev.runs = [{ t: joinCont(pt, bt) }];
          prev.size = Math.max(prev.size || 0, b.size || 0) || prev.size;
          continue;
        }
      }
      out.push(b);
    }
    return out;
  }

  /* -------------------------------------------------- 跨行断词修复（方案 B 之二） */

  /** 这些"小词"出现在 xxx/yyy 前面时不能粘（否则把 "review and/or" 变成 "reviewand/or"） */
  const SMALL_WORD = /^(and|or|of|to|in|on|at|by|for|the|a|an|as|is|be|we|it|its|his|her|our|their|this|that|these|those|with|from|into|via|per|vs|et|al|not|but|may|can|has|have|was|were|are|all|any|one|two|new|use|used)$/i;

  /**
   * 修"跨行被劈开的单词"。PDF 文字层在行尾把单词切断，有两种表现：
   *   1) 带连字符：`sleep distur-bance/insomnia`（连字符是排版加的，不是原词）
   *   2) 空格隔开：`sleep distur bance/insomnia`
   * 判据不靠词典，靠**本文自证**：把全文档里"独立出现的词"（按空格切分、保留连字符）
   * 收集成集合；若断开处的后半截从来不曾独立出现过（`bance` 从不单独出现），
   * 就判定它是被切掉的碎片，把两截粘回去；反之（`analysis`、`coding`、`treatment`
   * 都独立出现过）说明是真正的连字符复合词，原样保留。
   */
  function repairBrokenWords(t, vocab) {
    let s = String(t || '');
    if (!s) return s;
    const known = b => vocab && vocab.has(b);
    /* 1) 连字符（含 U+2010/U+2011）断词：两端任一侧曾在文中独立出现 → 是真复合词 */
    s = s.replace(/([A-Za-z]{2,})[-\u2010\u2011]([a-z]{2,})/g, function (m, a, b) {
      if (known(a) || known(b)) return m;           // meta-analysis / performance-enhancing 保留
      if (!/^[a-z]{2,12}$/.test(b)) return m;
      return a + b;                                 // distur-bance → disturbance
    });
    /* 2) 空格断词：仅当"前截和后半截都不曾在文档里独立出现过"才敢粘 */
    s = s.replace(/\b([A-Za-z]{2,16})[ \u00a0]+([a-z]{2,12})(?=[/\s,.;:)])/g, function (m, a, b) {
      if (known(a) || known(b)) return m;           // sleep|disturbance 这种真断行不动
      if (SMALL_WORD.test(b) || SMALL_WORD.test(a)) return m;
      return a + b;
    });
    return s;
  }

  /** 对整段做断词修复；一旦改动就收敛成单 run（碎片都在纯文本里，样式差异可忽略） */
  function repairBrokenWordsInBlock(b, vocab) {
    if (!b || b.type !== 'paragraph' || !b.runs || !b.runs.length) return;
    const flat = core.normSpace(b.runs.map(r => (r && r.t) || '').join(''));
    const fixed = repairBrokenWords(flat, vocab);
    if (fixed === flat) return;
    const first = b.runs[0] || {};
    const keep = {};
    ['b', 'i', 'u', 'strike', 'sup', 'sub', 'size', 'color', 'font'].forEach(k => { if (first[k] != null) keep[k] = first[k]; });
    keep.t = fixed;
    b.runs = [keep];
  }

  /** 全文档"独立出现过的词"集合：按空白切分，只留字母与连字符（连字符保留，
   *  这样 `distur-bance` 贡献的是 `distur-bance` 整体，不会把 `bance` 记成真词） */
  function buildVocab(pages) {
    const set = new Set();
    pages.forEach(p => (p.items || []).forEach(it => {
      const s = String(it.str || '');
      s.split(/[\s\u00a0]+/).forEach(w => {
        const t = w.replace(/^[^A-Za-z]+|[^A-Za-z\u2010\u2011-]+$/g, '').toLowerCase();
        if (t && t.length >= 3 && /^[a-z\u2010\u2011-]+$/.test(t)) set.add(t);
      });
    }));
    return set;
  }

  /* -------------------------------------------------- 侧栏容器的"吸收"（方案 B 之三） */

  /** 是不是"左窄右宽"的侧栏容器（期刊首页那种：左边元信息栏 + 右边正文栏） */
  function isSidebarContainer(b, pageW) {
    if (!b || b.type !== 'container' || !b.columns || b.columns.length < 2) return false;
    const ws = b.columns.map(g => Number(g.width) || 0);
    const mx = Math.max.apply(null, ws), mn = Math.min.apply(null, ws);
    if (!(mn > 0) || mx / mn < 1.6) return false;
    /* 贴纸边（左边距 < 页宽 25%）才算首页侧栏；正文页的双栏不吸收 */
    return (Number(b.left) || 1e9) <= (pageW || 595) * 0.25;
  }

  /**
   * 把侧栏容器之后的正文段"收回"它的最后一栏。
   * 为什么必须收：容器自己是一个节，容器之后的段落会另起一节、按整页宽排，
   * 于是首页正文变成"左边侧栏 + 右边窄栏 + 下面通页"，比不贴左还乱。
   */
  function absorbTrailingParagraphs(list, pageW) {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if (isSidebarContainer(b, pageW)) {
        const last = b.columns[b.columns.length - 1];
        let j = i + 1;
        while (j < list.length && list[j] && list[j].type === 'paragraph') {
          last.blocks = (last.blocks || []).concat([list[j]]);
          j++;
        }
        out.push(b);
        i = j - 1;
        continue;
      }
      out.push(b);
    }
    return out;
  }

  /* -------------------------------------------------- 行块 → 表格（表格优先） */

  /** 表格标题行（"表 1 …" / "Table 1 …"）：合并碎片时遇到它就停下 */
  function isTableCaption(line) {
    const t = String((line && line.text) || '').trim();
    return /^(表|图|圖|Table|TABLE|Tab\.)\s*\d/.test(t);
  }

  /**
   * 能否把当前表格碎片并进上一个表格碎片。
   * 背景：PDF 里表格没有结构，只能靠坐标推断；原实现遇到"列数变化"就断开，
   * 于是一张 6 行的表会被切成 3 个"2 行"碎片（实测一篇论文 20 个表格里
   * 19 个都是 2 行碎片 + 1 个 39 行巨表）。这里做保守合并：
   *   · 两块必须紧挨着（中间没有正文行、没有表格标题行）
   *   · 列数相差不超过 2（4 列表格不会和正文段拼在一起）
   *   · 合并后总行数不超过上限
   * 目标：把"一张表被切碎"还原回来，又不把"两张真表"误粘。
   */
  function canMergeTable(prev, cur, lines) {
    if (!prev || !cur || !prev.table || !cur.table) return false;
    const pc = prev.table.colCount || 0, cc = cur.table.colCount || 0;
    if (!pc || !cc) return false;
    if (Math.abs(pc - cc) > 2) return false;
    const between = lines.slice(prev.endIndex, cur.startIndex);
    for (const ln of between) {
      if (!ln) continue;
      if (isTableCaption(ln)) return false;
      const txt = String(ln.text || '').trim();
      // 非空、又不像"零星数字/符号" → 视为正文，不合并
      if (txt && txt.length > 3 && !/^[\d\s.,%\-–—()]+$/.test(txt)) return false;
    }
    const prevRows = (prev.table.rows || []).length;
    const curRows = (cur.table.rows || []).length;
    if (prevRows + curRows > 120) return false;
    return true;
  }

  /** 拼接两个表格碎片（列数不同时按较宽的一侧保留） */
  function mergeTables(a, b) {
    return {
      rows: (a.rows || []).concat(b.rows || []),
      colCount: Math.max(a.colCount || 0, b.colCount || 0),
      quality: Math.min(a.quality == null ? 1 : a.quality, b.quality == null ? 1 : b.quality),
      merged: true
    };
  }

  /**
   * 在区域内找出连续的表格行，切开成表格块 / 段落块。
   * 相邻的表格碎片会按 canMergeTable 的规则合并回一张表。
   */
  function segmentTableAndText(lines) {
    const out = [];
    let lastTable = null;      // 最近一个表格段（可能被 text 段隔开，仍可尝试合并）
    let i = 0;
    /* 两列表最容易误判：双栏正文被拍平后每行正好两个"格"，图注那几行
     * （Nature Fig.1 图注）也一样。真两列表的格子短，正文/图注的格子长。 */
    const cellMaxLen = function (tb) {
      let m = 0;
      for (const row of (tb && tb.grid) || []) {
        for (const c of row) {
          if (!c || !c.items) continue;
          const n = c.items.map(function (x) { return x.str || ''; }).join('').trim().length;
          if (n > m) m = n;
        }
      }
      return m;
    };
    while (i < lines.length) {
      let found = null;
      // 优先取"从 i 开始最长且成立"的表格
      for (let j = lines.length; j >= i + 2; j--) {
        const cand = lines.slice(i, j);
        const t = layout.detectTable(cand, { minCols: 2, minRows: 2 });
        if (!(t && t.quality >= 0.8 && t.colCount >= 2)) continue;
        if (t.colCount === 2 && cellMaxLen(t) > 40) continue;
        found = { t: t, lines: cand }; break;
      }
      if (found) {
        const seg = {
          kind: 'table', table: found.t, lines: found.lines,
          startIndex: i, endIndex: i + found.lines.length
        };
        /* 尝试并入"上一个表格段"（中间可能夹着被单独判成 text 的
         * 数字行 / 空白行——它们不应当阻止合并，由 canMergeTable 判定）。 */
        const prev = lastTable;
        if (prev && prev.endIndex <= seg.startIndex && canMergeTable(prev, seg, lines)) {
          prev.table = mergeTables(prev.table, seg.table);
          prev.lines = prev.lines.concat(seg.lines);
          prev.endIndex = seg.endIndex;
          prev.mergedCount = (prev.mergedCount || 1) + 1;
        } else {
          out.push(seg);
          lastTable = seg;
        }
        i += found.lines.length;
        continue;
      }
      // 否则并入文本行
      if (out.length && out[out.length - 1].kind === 'text') out[out.length - 1].lines.push(lines[i]);
      else out.push({ kind: 'text', lines: [lines[i]] });
      i++;
    }
    return out;
  }

  /* ======================================================================
   * 图片还原
   * ----------------------------------------------------------------------
   * 目标：原文里的图原样搬进 Word，图内文字不翻译。
   *   ① 位图（paintImageXObject 等）：直接从 pdf.js 的对象池里取像素；
   *   ② 矢量图（森林图 / PRISMA 流程图 / 折线图）：PDF 里没有"图"这个对象，
   *      只有一堆线和字。必须用浏览器 canvas 把这一块光栅化成 PNG。
   *
   * 两件事都靠 operator list 里的几何：PDF 的图形指令都受 CTM（当前变换矩阵）
   * 控制，所以要先 save/restore/transform 地模拟一遍，才能算出真的包围盒。
   * 曾经的教训：想从"图片指令前几条里找 transform"定位，抓到的矩阵和实际位置
   * 完全对不上（27×28pt 的 logo 被算到页面另一头）。
   * ==================================================================== */

  function mulMat(m1, m2) {
    return [
      m1[0] * m2[0] + m1[2] * m2[1],
      m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3],
      m1[1] * m2[2] + m1[3] * m2[3],
      m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
      m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
    ];
  }

  function applyMat(m, x, y) {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  }

  function boxOfPoints(pts) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < pts.length; i += 2) {
      const x = pts[i], y = pts[i + 1];
      if (!isFinite(x) || !isFinite(y)) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    if (!isFinite(x0)) return null;
    return { x0: x0, y0: y0, x1: x1, y1: y1 };
  }

  /** 一段路径指令 → 用户空间包围盒（曲线只取控制点，够用） */
  function pathBBox(codes, nums, ctm, O) {
    if (!codes || !nums) return null;
    let i = 0;
    const pts = [];
    for (let k = 0; k < codes.length; k++) {
      const code = codes[k];
      if (code === O.moveTo || code === O.lineTo) {
        pts.push.apply(pts, applyMat(ctm, nums[i], nums[i + 1])); i += 2;
      } else if (code === O.curveTo) {
        for (let j = 0; j < 3; j++) pts.push.apply(pts, applyMat(ctm, nums[i + j * 2], nums[i + j * 2 + 1]));
        i += 6;
      } else if (code === O.curveTo2 || code === O.curveTo3) {
        for (let j = 0; j < 2; j++) pts.push.apply(pts, applyMat(ctm, nums[i + j * 2], nums[i + j * 2 + 1]));
        i += 4;
      } else if (code === O.closePath) {
        // 无参数
      } else if (code === O.rectangle) {
        const x = nums[i], y = nums[i + 1], w = nums[i + 2], h = nums[i + 3];
        pts.push.apply(pts, applyMat(ctm, x, y));
        pts.push.apply(pts, applyMat(ctm, x + w, y + h));
        i += 4;
      } else {
        // 未知指令：后面的参数长度不可知，放弃这一条路径
        return null;
      }
    }
    return boxOfPoints(pts);
  }

  /**
   * 扫一遍 operator list：收集矢量图元（线/框/曲线）与位图位置。
   * 全部坐标都是 PDF 用户空间（y 轴向上），与文字项一致。
   */
  async function collectDrawOps(page, pdfjs) {
    const out = { prims: [], images: [] };
    const O = (pdfjs && pdfjs.OPS) || {};
    let list = null;
    try { list = await page.getOperatorList(); } catch (e) { return out; }
    if (!list || !list.fnArray) return out;
    const fns = list.fnArray, args = list.argsArray;
    const stack = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    /* 整页背景矩形/边框不要当成"图形证据"，它们每页都有 */
    const pageW = (page.view && page.view[2] - page.view[0]) || 595;
    const pageH = (page.view && page.view[3] - page.view[1]) || 842;
    const bigArea = pageW * pageH * 0.75;
    const addPrim = (bb) => {
      if (!bb) return;
      const w = bb.x1 - bb.x0, h = bb.y1 - bb.y0;
      if (w * h > bigArea) return;
      if (w < 0.6 && h < 0.6) return;
      out.prims.push(bb);
    };
    for (let idx = 0; idx < fns.length; idx++) {
      const fn = fns[idx], a = args[idx];
      if (fn === O.save) { stack.push(ctm); continue; }
      if (fn === O.restore) { if (stack.length) ctm = stack.pop(); continue; }
      if (fn === O.transform) { if (a && a[0]) ctm = mulMat(ctm, a[0]); continue; }
      if (O.setTransform !== undefined && fn === O.setTransform) { if (a && a[0]) ctm = a[0].slice(); continue; }
      if (fn === O.paintFormXObjectBegin) { stack.push(ctm); if (a && a[0]) ctm = mulMat(ctm, a[0]); continue; }
      if (fn === O.paintFormXObjectEnd) { if (stack.length) ctm = stack.pop(); continue; }
      if (fn === O.constructPath && a) { addPrim(pathBBox(a[0], a[1], ctm, O)); continue; }
      if (O.rectangle !== undefined && fn === O.rectangle && a) {
        addPrim(pathBBox([O.rectangle], a, ctm, O));
        continue;
      }
      /* 位图：图像被画在单位正方形上，由 CTM 决定大小与位置 */
      if (fn === O.paintImageXObject || fn === O.paintJpegXObject) {
        const id = a && a[0];
        if (typeof id !== 'string') continue;
        const bb = boxOfPoints([].concat(
          applyMat(ctm, 0, 0), applyMat(ctm, 1, 0), applyMat(ctm, 0, 1), applyMat(ctm, 1, 1)
        ));
        out.images.push({ objId: id, w: a[1] || 0, h: a[2] || 0, box: bb });
        continue;
      }
      if (fn === O.paintInlineImageXObject || fn === O.paintImageMaskXObject) {
        const img = a && a[0];
        if (!img || !img.width) continue;
        const bb = boxOfPoints([].concat(
          applyMat(ctm, 0, 0), applyMat(ctm, 1, 0), applyMat(ctm, 0, 1), applyMat(ctm, 1, 1)
        ));
        out.images.push({ obj: img, w: img.width, h: img.height, box: bb });
      }
    }
    /* 取像素：getOperatorList 之后对象池里已经有了 */
    for (const im of out.images) {
      if (im.obj || !im.objId) continue;
      try {
        page.objs.get(im.objId, function (obj) { im.obj = obj; });
      } catch (e) { /* 取不到就当没有 */ }
    }
    return out;
  }

  /* ---------------------------------------------------------------- PNG 编码 */
  /* 浏览器里走 canvas.toDataURL；Node/沙箱里没有 canvas，就自己编码 PNG。
   * 不依赖 zlib：用 deflate 的"存储块"（不压缩），docx 打包时还会再压一次。 */
  let crcTable = null;
  function crc32(bytes) {
    if (!crcTable) {
      crcTable = new Int32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        crcTable[n] = c;
      }
    }
    let c = -1;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  }

  function adler32(bytes) {
    let a = 1, b = 0;
    for (let i = 0; i < bytes.length; i++) {
      a = (a + bytes[i]) % 65521;
      b = (b + a) % 65521;
    }
    return ((b << 16) | a) >>> 0;
  }

  function be32(n) {
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  }

  function pngChunk(type, data) {
    const t = [];
    for (let i = 0; i < type.length; i++) t.push(type.charCodeAt(i));
    const body = t.concat(data);
    return be32(data.length).concat(body, be32(crc32(body)));
  }

  /** RGBA → PNG（RGB，去掉 alpha；透明处默认白底） */
  function encodePNG(rgba, w, h) {
    const stride = w * 3;
    const raw = new Uint8Array((stride + 1) * h);
    for (let y = 0; y < h; y++) {
      raw[y * (stride + 1)] = 0;
      for (let x = 0; x < w; x++) {
        const s = (y * w + x) * 4, d = y * (stride + 1) + 1 + x * 3;
        const a = rgba[s + 3] / 255;
        raw[d] = Math.round(rgba[s] * a + 255 * (1 - a));
        raw[d + 1] = Math.round(rgba[s + 1] * a + 255 * (1 - a));
        raw[d + 2] = Math.round(rgba[s + 2] * a + 255 * (1 - a));
      }
    }
    /* zlib 流：0x78 0x01 + 存储块 + adler32 */
    const z = [0x78, 0x01];
    const MAX = 65535;
    for (let off = 0; off < raw.length; off += MAX) {
      const len = Math.min(MAX, raw.length - off);
      const last = (off + len >= raw.length) ? 1 : 0;
      z.push(last, len & 255, (len >>> 8) & 255, (~len) & 255, ((~len) >>> 8) & 255);
      for (let i = 0; i < len; i++) z.push(raw[off + i]);
    }
    z.push.apply(z, be32(adler32(raw)));
    const ihdr = [].concat(be32(w), be32(h), [8, 2, 0, 0, 0]);
    const bytes = [137, 80, 78, 71, 13, 10, 26, 10]
      .concat(pngChunk('IHDR', ihdr), pngChunk('IDAT', z), pngChunk('IEND', []));
    let s = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      s += String.fromCharCode.apply(null, bytes.slice(i, i + 8192));
    }
    return 'data:image/png;base64,' + btoa(s);
  }

  function canCanvas() {
    try {
      if (typeof document === 'undefined' || !document.createElement) return false;
      const c = document.createElement('canvas');
      return !!(c && typeof c.getContext === 'function' && c.getContext('2d'));
    } catch (e) { return false; }
  }

  /** pdf.js 的图像对象 → RGBA 像素 */
  function imagePixels(obj) {
    if (!obj || !obj.data) return null;
    const w = obj.width, h = obj.height;
    if (!(w > 0 && h > 0)) return null;
    const src = obj.data;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const kind = obj.kind;
    if (kind === 3) {                                   // RGBA_32BPP
      if (src.length < w * h * 4) return null;
      rgba.set(src.subarray(0, w * h * 4));
      return { w: w, h: h, rgba: rgba };
    }
    if (kind === 2 || kind === undefined) {             // RGB_24BPP
      if (src.length < w * h * 3) return null;
      for (let i = 0, j = 0; i < w * h; i++, j += 3) {
        rgba[i * 4] = src[j]; rgba[i * 4 + 1] = src[j + 1]; rgba[i * 4 + 2] = src[j + 2]; rgba[i * 4 + 3] = 255;
      }
      return { w: w, h: h, rgba: rgba };
    }
    if (kind === 1) {                                   // GRAYSCALE_1BPP：1=白
      const rowBytes = (w + 7) >> 3;
      if (src.length < rowBytes * h) return null;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const bit = (src[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1;
          const v = bit ? 255 : 0;
          const i = (y * w + x) * 4;
          rgba[i] = rgba[i + 1] = rgba[i + 2] = v; rgba[i + 3] = 255;
        }
      }
      return { w: w, h: h, rgba: rgba };
    }
    return null;
  }

  function pixelsToDataUrl(pix) {
    if (!pix) return null;
    if (canCanvas()) {
      try {
        const c = document.createElement('canvas');
        c.width = pix.w; c.height = pix.h;
        const ctx = c.getContext('2d');
        const img = ctx.createImageData(pix.w, pix.h);
        img.data.set(pix.rgba);
        ctx.putImageData(img, 0, 0);
        return c.toDataURL('image/png');
      } catch (e) { /* 落到手写编码 */ }
    }
    return encodePNG(pix.rgba, pix.w, pix.h);
  }

  /* ------------------------------------------------------------ 图形区判据 */

  let lastFigDebug = null;
  const figClaims = [];

  function isNumToken(t) {
    return /^[−\-–—+±<>≤≥~]?\(?[0-9][0-9.,%]*\)?[.,;:%)]*$/.test(t) ||
      /^[0-9]+[.,%]?$/.test(t);
  }

  /**
   * 把页面里的"小字"按视觉行归堆。
   *
   * 为什么不用 layout.analyzePage 的行：版面分析会把森林图切成 8 个横带
   * （左列标签、中间图形、右列数字各成一栏），按区域判图必然只剩碎片。
   * 这里直接用原始 item：字号 ≤ 正文 0.86 倍的小字按 y 聚成行，再 2D 聚成块。
   * 正文本身字号更大，天然被排除，所以左栏正文不会和右栏图形黏在一起。
   */
  function figureRows(items, bodyRef) {
    const cand = [];
    for (const it of items || []) {
      const s = it.size || 0;
      if (!(s > 0) || s > bodyRef * 0.86) continue;
      if (!String(it.str || '').trim()) continue;
      cand.push({ it: it, s: s, cy: (it.y0 + it.y1) / 2 });
    }
    cand.sort(function (a, b) { return (b.cy - a.cy) || (a.it.x0 - b.it.x0); });
    const rows = [];
    for (const c of cand) {
      const last = rows[rows.length - 1];
      if (!last || Math.abs(last.cy - c.cy) > Math.max(1.6, c.s * 0.38)) {
        rows.push({ cy: c.cy, items: [c.it] });
      } else {
        last.items.push(c.it);
        last.cy = (last.cy * (last.items.length - 1) + c.cy) / last.items.length;
      }
    }
    for (const r of rows) {
      r.items.sort(function (a, b) { return a.x0 - b.x0; });
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, size = 0;
      for (const it of r.items) {
        if (it.x0 < x0) x0 = it.x0;
        if (it.x1 > x1) x1 = it.x1;
        if (it.y0 < y0) y0 = it.y0;
        if (it.y1 > y1) y1 = it.y1;
        if ((it.size || 0) > size) size = it.size;
      }
      r.x0 = x0; r.x1 = x1; r.y0 = y0; r.y1 = y1; r.size = size;
      const text = r.items.map(function (i) { return i.str; }).join(' ').replace(/\s+/g, ' ').trim();
      const tokens = text.split(' ').filter(Boolean);
      const num = tokens.filter(isNumToken).length;
      const short = tokens.filter(function (t) { return t.replace(/[^\w]/g, '').length <= 3; }).length;
      r.text = text;
      r.n = tokens.length;
      r.num = num;
      r.numR = tokens.length ? num / tokens.length : 0;
      r.shortR = tokens.length ? short / tokens.length : 0;
      r.caption = /^(?:Fig\.?|Figure|FIGURE|Tab\.?|Table|TABLE|\u56fe|\u8868)\s*[0-9]/i.test(text);
      r.endsSentence = /[.;!?]\s*$/.test(text) && tokens.length >= 5;
      /* 散文行（图题、说明文字）：词多、数字少、也不是数字碎片 → 不能算图里的字 */
      /* 长行（>110 字符）一律按正文处理：Nature 这类正文字号 8.25pt，
       * 与图里标签（5.5~7pt）只差一点点，靠字号区分会连正文一起吞。 */
      r.prose = !r.caption && ((tokens.length >= 6 && r.numR < 0.15 && r.shortR < 0.35) || text.length > 110);
      r.digit = /[0-9]/.test(text);
      /* 这一行像不像"图里的字" */
      r.fig = !r.caption && !r.prose && r.size <= bodyRef * 0.86 &&
        (r.digit || r.size <= bodyRef * 0.76);
    }
    return rows;
  }

  /**
   * 找"图形区"（矢量图那一块的字）。
   *
   * 判据（全部满足才出图，宁可漏判也不误判 —— 误判会把正文整段吞掉）：
   *   · 小字行（字号 ≤ 正文 0.86 倍），且不是图题/散文；
   *   · 行与行纵向贴合、横向有重叠，连成一块；至少 4 行、8 个片段、60×36pt；
   *   · 数字占比够高（森林图的刻度和效应值）或几乎没有句子；
   *   · 框内真的有 ≥6 条"非表格线"的矢量图元（表格只有横线，另有 tablesFromRules 处理）；
   *   · 不与用横线认出来的表格大面积重叠。
   *
   * 返回的矩形统一用 y 轴向上（与 items / 光栅化一致），另附 y0down/y1down。
   */
  function detectFigureZones(pgItems, drawOps, pgW, pgH, bodyRef, ruleTables, debug) {
    const zones = [];
    const prims = (drawOps && drawOps.prims) || [];
    const primsDown = prims.map(function (p) {
      return { x0: p.x0, x1: p.x1, y0: pgH - p.y1, y1: pgH - p.y0 };
    });
    const tables = (ruleTables || []).map(function (t) {
      return { x0: -Infinity, x1: Infinity, y0: t.y0, y1: t.y1 };
    });
    const allRows = figureRows(pgItems, bodyRef);
    /* 页眉带（顶 6%）不算图里的字：Nature 的 DOI 行是 8pt 小字、数字多，
     * 会被当成图内标签，结果整张图的上沿被拉到页眉，英文 DOI 又留在底图里。 */
    const rows = allRows.filter(function (r) { return r.fig && (pgH - r.y1) > pgH * 0.06; });
    const capRows = allRows.filter(function (r) { return r.caption; });
    lastFigDebug = {
      items: (pgItems || []).length, bodyRef: bodyRef, rows: rows.length,
      sample: rows.slice(0, 8).map(function (r) { return Math.round(r.size) + 'pt ' + r.text.slice(0, 40); }),
      runs: 0, kept: 0, detail: !!debug
    };
    lastFigDebug.why = [];
    /* 从上往下把行连成块：纵向缝隙不超过 3.2 倍行高（14pt 兜底），横向要压住 */
    const runs = [];
    for (const r of rows) {
      const cur = runs[runs.length - 1];
      if (cur) {
        const gap = (pgH - r.y1) - cur.yBot;              // 上一块底边到本行上沿的距离（y 向下）
        const ov = Math.min(cur.x1, r.x1) - Math.max(cur.x0, r.x0);
        const wmin = Math.min(cur.x1 - cur.x0, r.x1 - r.x0);
        /* 行距常常小于字号（框会互相压住），所以下界允许压一行；上界容忍流程图里的
         * 空档（框与框之间 10-20pt），但只在小字行之间生效，正文不会被牵连。 */
        if (gap >= -Math.max(3, cur.size) && gap <= Math.max(cur.size * 4.5, 24) && ov >= Math.max(4, wmin * 0.25)) {
          cur.rows.push(r);
          cur.x0 = Math.min(cur.x0, r.x0); cur.x1 = Math.max(cur.x1, r.x1);
          cur.yBot = pgH - r.y0;
          cur.size = Math.max(cur.size, r.size);
          continue;
        }
      }
      runs.push({
        rows: [r], x0: r.x0, x1: r.x1, y0down: pgH - r.y1, yBot: pgH - r.y0, size: r.size
      });
    }
    for (const run of runs) {
      const zone = zoneFromRun(run);
      if (!zone) continue;
      const grown = growZone(zone, new Set(run.rows));
      /* 长完还要再量一次：图区不能长成整页。曾把整页 Table 1 光栅成一张图，
       * 正文全变成图片、连翻译都跳过了（Nature Medicine 那篇第 2、3 页）。 */
      if (grown.w * grown.h > pgW * pgH * 0.5) {
        lastFigDebug.why.push('grown-page ' + Math.round(grown.w) + 'x' + Math.round(grown.h));
        continue;
      }
      zones.push(grown);
    }
    lastFigDebug.runs = runs.length;
    lastFigDebug.kept = zones.length;
    if (lastFigDebug.detail) {
      lastFigDebug.runInfo = runs.map(function (r) {
        return { n: r.rows.length, top: +(pgH - r.rows[0].y1).toFixed(1), bot: +(r.yBot).toFixed(1),
          x: Math.round(r.x0) + '-' + Math.round(r.x1), t: String(r.rows[0].text || '').slice(0, 26) };
      });
      lastFigDebug.rowsInfo = rows.map(function (r) {
        return [+(pgH - r.y1).toFixed(1), r.size, String(r.text).slice(0, 26)];
      });
    }
    detectFigureZones.last = lastFigDebug;
    return zones;

    function zoneFromRun(run) {
      const items = [];
      for (const r of run.rows) for (const it of r.items) items.push(it);
      if (run.rows.length < 4 || items.length < 8) {
        lastFigDebug.why.push('rows=' + run.rows.length + ' items=' + items.length);
        return null;
      }
      const x0 = run.x0, x1 = run.x1;
      const y0down = run.y0down, y1down = run.yBot;
      const bw = x1 - x0, bh = y1down - y0down;
      if (!(bw >= 60 && bh >= 36)) {
        lastFigDebug.why.push('box=' + Math.round(bw) + 'x' + Math.round(bh) + ' rows=' + run.rows.length);
        return null;
      }
      let num = 0, tok = 0, sent = 0;
      for (const r of run.rows) {
        num += r.num; tok += r.n;
        if (r.endsSentence) sent++;
      }
      const numR = tok ? num / tok : 0;
      if (!(numR >= 0.18 || sent / run.rows.length <= 0.15)) {
        lastFigDebug.why.push('numR=' + numR.toFixed(2) + ' sent=' + sent + '/' + run.rows.length);
        return null;
      }
      /* 纯数字碎片行不能单独成图：作者名后面的单位番号（上标 1、2、3,5）字号小、
       * 数字多，曾被判成"图里的字"，把整块作者名单光栅成图片。图里至少得有一行
       * 像样的文字标签（Study / ART type = IVF / 框里的短语）。 */
      if (!run.rows.some(function (r) { return /[A-Za-z\u4e00-\u9fff]{3,}/.test(r.text); })) {
        lastFigDebug.why.push('no-label');
        return null;
      }
      /* 一张图顶多占半页；超过说明判据已经跑偏（整页表格、整页正文） */
      if (bw * bh > pgW * pgH * 0.5) {
        lastFigDebug.why.push('page-block ' + Math.round(bw) + 'x' + Math.round(bh));
        return null;
      }
      /* 表格保护：整页表格的横线会让"数字很多"看起来像图 */
      for (const t of tables) {
        const oy = Math.min(y1down, t.y1) - Math.max(y0down, t.y0);
        if (oy > bh * 0.3) { lastFigDebug.why.push('table-overlap'); return null; }
      }
      /* 矢量证据：框内有足够多的"非表格线"图元 */
      let graphic = 0;
      for (const p of primsDown) {
        if (p.x1 < x0 - 6 || p.x0 > x1 + 6 || p.y1 < y0down - 6 || p.y0 > y1down + 6) continue;
        const pw = p.x1 - p.x0, ph = p.y1 - p.y0;
        const rule = (ph <= 2.2 && pw >= bw * 0.6) || (pw <= 2.2 && ph >= bh * 0.6);
        if (!rule) graphic++;
      }
      if (graphic < 6) { lastFigDebug.why.push('graphic=' + graphic); return null; }
      if (bw > pgW * 0.88 && bh > pgH * 0.88) { lastFigDebug.why.push('fullpage'); return null; }      // 满页图形，风险大
      return {
        x0: x0, x1: x1,
        /* y 换算回"y 轴向上" */
        y0: pgH - y1down, y1: pgH - y0down,
        y0down: y0down, y1down: y1down,
        items: items, itemSet: new Set(items), kind: 'vector', graphic: graphic,
        lineCount: run.rows.length, w: bw, h: bh
      };
    }

    /**
     * 把相邻的"图里的字"并进图区。
     *
     * 为什么要长：森林图的列表头（Study / logRR / Weight…）、每组分组的
     * "ART type = IVF"、底下的 Heterogeneity 脚注，和主体数据行之间常隔着
     * 十几 pt 的空档，聚行时被切成单行小块，于是图区的框只盖住中间一截，
     * 剩下的字既没被剔除也没进图，Word 里就成了图+碎片并存。
     * 只吃 rows 列表里的行（图题/散文早已被过滤掉），所以不会跨过图题去吃正文。
     */
    function growZone(zone, seed) {
      let x0 = zone.x0, x1 = zone.x1, top = zone.y0down, bot = zone.y1down;
      const got = new Set(zone.items);
      const inRun = new Set(seed);
      /* 只在种子周围"补上漏掉的标签行"，不允许滚雪球长到整页。
       * 上限 2.8 倍面积：森林图补列头/脚注够用，整页表格会被挡住。 */
      const seedArea = Math.max(1, (zone.w || (x1 - x0)) * (zone.h || (bot - top)));
      /* 跨栏流程图（Nature Fig.1 这种左右两半）靠矢量框一路长过去，
       * 2.8 倍面积的上限会在右半边中途刹住，所以给矢量生长留更大的额度，
       * 但始终不超过半页——半页以上的"图"多半是整页大表。 */
      const growMax = Math.min(seedArea * 6, pgW * pgH * 0.55);
      const tooBig = function (nx0, nx1, nt, nb) {
        return (nx1 - nx0) * (nb - nt) > growMax;
      };
      let changed = true, guard = 0, grew = false;
      while (changed && guard++ < 20) {
        changed = false;
        for (const r of rows) {
          if (inRun.has(r)) continue;
          const rt = pgH - r.y1, rb = pgH - r.y0;
          if (rb < top - 20 || rt > bot + 20) continue;
          const ov = Math.min(x1, r.x1) - Math.max(x0, r.x0);
          const wmin = Math.min(x1 - x0, r.x1 - r.x0);
          if (ov < Math.max(4, wmin * 0.35)) continue;
          /* 正文长行绝不并进图区：图注/表注之外的长句子成行横跨整栏，
           * 一旦被并进来就会顺着行距一路吞到页底，最终把整页正文光栅掉
           * （真实故障：Nature Medicine 第 2、3 页整页变图片、英文没翻译）。 */
          const rowTxt = (r.items || []).map(function (i) { return i.str || ''; }).join(' ');
          if (rowTxt.length > 90 && (r.x1 - r.x0) > pgW * 0.6) continue;
          inRun.add(r); changed = true; grew = true;
          for (const it of r.items) got.add(it);
          const nx0 = Math.min(x0, r.x0), nx1 = Math.max(x1, r.x1);
          const nt = Math.min(top, rt), nb = Math.max(bot, rb);
          if (tooBig(nx0, nx1, nt, nb)) { inRun.delete(r); continue; }
          x0 = nx0; x1 = nx1; top = nt; bot = nb;
        }
      }
      /* 顺着矢量图元继续长：流程图（PRISMA）的框线是连着的，而框里的字
       * 是整句（被当成散文过滤掉了），只靠文字行永远盖不住整张流程图。
       * 长线（表格横线、页眉分隔线）不参与，否则会沿着一条横线把整页包进来。 */
      for (let pass = 0; pass < 6; pass++) {
        let more = false;
        for (const p of primsDown) {
          const pw = p.x1 - p.x0, ph = p.y1 - p.y0;
          if ((ph <= 2.2 && pw >= pgW * 0.5) || (pw <= 2.2 && ph >= pgH * 0.5)) continue;
          if (p.x1 < x0 - 8 || p.x0 > x1 + 8 || p.y1 < top - 8 || p.y0 > bot + 8) continue;
          const nx0 = Math.min(x0, p.x0), nx1 = Math.max(x1, p.x1);
          const nt = Math.min(top, p.y0), nb = Math.max(bot, p.y1);
          if (nx0 === x0 && nx1 === x1 && nt === top && nb === bot) continue;
          if (tooBig(nx0, nx1, nt, nb)) continue;
          if (debug) (lastFigDebug.primAdd = lastFigDebug.primAdd || []).push(
            [pass, Math.round(p.x0), Math.round(p.y0), Math.round(p.x1), Math.round(p.y1)]);
          x0 = nx0; x1 = nx1; top = nt; bot = nb; more = true; grew = true;
        }
        if (!more) break;
      }
      /* 图题不归图：图题要翻译成中文放在图下面，光栅里再留一份英文就是重复。
       * 框长过头时裁到图题上沿（图题在上方的极少见，那种就裁下沿）。 */
      for (const c of capRows) {
        const ct = pgH - c.y1, cb = pgH - c.y0;
        if (Math.min(x1, c.x1) - Math.max(x0, c.x0) < 6) continue;
        if (cb < top || ct > bot) continue;
        if (ct >= top) bot = Math.min(bot, ct - 2);
        else top = Math.max(top, cb + 2);
      }
      /* 图题是图区的"权威下沿"：流程图下半截（Follow-up / Analysis 那几行）框稀字少，
       * 生长会提前收手，图就只剩上半张、剩下的字又被当正文排进 Word（Nature Fig.1）。
       * 只要图题在下方 200pt 内、中间没有散文行，就把下沿顶到图题上沿。 */
      for (const c of capRows) {
        const ct = pgH - c.y1, cb = pgH - c.y0;
        if (Math.min(x1, c.x1) - Math.max(x0, c.x0) < 6) continue;
        if (cb < bot || cb - bot > 200) continue;
        const between = rows.filter(function (r) {
          const rt = pgH - r.y1, rb = pgH - r.y0;
          return rb > bot + 1 && rt < cb - 1;
        });
        if (between.some(function (r) { return r.prose; })) continue;
        const nx1 = Math.max(x1, c.x1), nx0 = Math.min(x0, c.x0);
        const nb = Math.min(cb - 2, pgH);
        if ((nx1 - nx0) * (nb - top) > growMax) continue;
        for (const r of between) { for (const it of r.items) got.add(it); inRun.add(r); }
        x1 = nx1; x0 = nx0; bot = nb; grew = true;
      }
      for (const it of Array.from(got)) {
        const cy = pgH - (it.y0 + it.y1) / 2;
        if (cy < top || cy > bot) got.delete(it);
      }
      if (!grew) return zone;
      return Object.assign({}, zone, {
        x0: x0, x1: x1, y0down: top, y1down: bot,
        y0: pgH - bot, y1: pgH - top, w: x1 - x0, h: bot - top,
        items: Array.from(got), itemSet: got
      });
    }
  }

  /**
   * 流程图/示意图（矢量）→ 图片区。
   * 只靠"零碎文字多"来判断会误伤表格，所以这里换一条纯几何证据：
   * 页面上有一簇互相靠近的矩形框（>=3 个，流程图/示意图的典型结构），
   * 框内的文字大多是短标签（不是成句正文），且整簇面积占页面 3%~85%。
   * 另外要求紧邻下方有一行以 Fig./Figure 开头的图题，避免把正文盒子当图。
   */
  function flowchartZones(pgItems, drawOps, pgW, pgH, ruleTables) {
    const prims = (drawOps && drawOps.prims) || [];
    const boxes = [];
    for (const p of prims) {
      const b = { x0: p.x0, x1: p.x1, y0: pgH - p.y1, y1: pgH - p.y0 };
      const w = b.x1 - b.x0, h = b.y1 - b.y0;
      if (w < 14 || h < 10 || w > pgW * 0.92 || h > pgH * 0.85) continue;
      boxes.push(b);
    }
    if (boxes.length < 3) return [];
    /* 聚类：间距 24pt 内的框算同一张图 */
    const clusters = [];
    for (const b of boxes) {
      let hit = null;
      for (const c of clusters) {
        if (b.x0 < c.x1 + 24 && b.x1 > c.x0 - 24 && b.y0 < c.y1 + 24 && b.y1 > c.y0 - 24) { hit = c; break; }
      }
      if (hit) {
        hit.x0 = Math.min(hit.x0, b.x0); hit.x1 = Math.max(hit.x1, b.x1);
        hit.y0 = Math.min(hit.y0, b.y0); hit.y1 = Math.max(hit.y1, b.y1); hit.n++;
        (hit.boxes || (hit.boxes = [])).push(b);
      } else {
        clusters.push({ x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, n: 1, boxes: [b] });
      }
    }
    const caps = (pgItems || []).filter(function (it) { return /^(Fig\.?|Figure)\s*\d/i.test(String(it.str || '').trim()); });
    const out = [];
    for (const c of clusters) {
      if (c.n < 3) continue;
      /* 表格网格会被当成"一簇框"：规则排列的行列（>=6 个不同行、>=3 个不同列）
       * 一律不当作流程图，交给横线表格那条路去还原。 */
      const ys = {}, xs = {};
      for (const bb of (c.boxes || [])) {
        ys[Math.round((bb.y0 + bb.y1) / 2 / 4)] = 1;
        xs[Math.round((bb.x0 + bb.x1) / 2 / 4)] = 1;
      }
      if (Object.keys(ys).length >= 6 && Object.keys(xs).length >= 3) continue;
      const w = c.x1 - c.x0, h = c.y1 - c.y0;
      const area = w * h;
      /* 半页以上的"框簇"多半是整页大表（单元格就是一个框），不按图处理 */
      if (area < pgW * pgH * 0.03 || area > pgW * pgH * 0.55) continue;
      /* 表格区不参与（横线表格已单独还原） */
      let overlapsTable = false;
      for (const t of (ruleTables || [])) {
        if (c.y1 > t.y0 - 6 && c.y0 < t.y1 + 6) { overlapsTable = true; break; }
      }
      if (overlapsTable) continue;
      const inside = (pgItems || []).filter(function (it) {
        const cx = (it.x0 + it.x1) / 2, cy = pgH - (it.y0 + it.y1) / 2;
        return cx > c.x0 - 4 && cx < c.x1 + 4 && cy > c.y0 - 4 && cy < c.y1 + 4;
      });
      if (inside.length < 3) continue;
      const short = inside.filter(function (it) {
        const t = String(it.str || '').trim();
        return t.length <= 70 && t.split(/\s+/).length <= 12;
      }).length;
      if (short / inside.length < 0.8) continue;
      /* 图题必须在这簇下方 0~90pt（图题在图上方的极少见，允许 0~20pt 上方） */
      let cap = null;
      for (const cp of caps) {
        const cy = pgH - (cp.y0 + cp.y1) / 2;
        if (cp.x1 < c.x0 || cp.x0 > c.x1) continue;
        if (cy >= c.y1 - 4 && cy <= c.y1 + 90) { cap = cp; break; }
        if (cy <= c.y0 + 4 && cy >= c.y0 - 20) { cap = cp; break; }
      }
      if (!cap) continue;
      const cyCap = pgH - (cap.y0 + cap.y1) / 2;
      const boxTop = c.y0 - 6;
      const boxBot = (cyCap > (c.y0 + c.y1) / 2) ? Math.min(c.y1 + 6, cyCap - 6) : c.y1 + 6;
      if (boxBot - boxTop < 40) continue;
      const zx0 = Math.max(0, c.x0 - 6), zx1 = Math.min(pgW, c.x1 + 6);
      const zy0 = Math.max(0, boxTop), zy1 = Math.min(pgH, boxBot);
      out.push({
        x0: zx0, x1: zx1,
        y0down: zy0, y1down: zy1,
        y0: pgH - zy1, y1: pgH - zy0,
        w: Math.round((zx1 - zx0) * 10) / 10,
        h: Math.round((zy1 - zy0) * 10) / 10,
        kind: 'vector', itemSet: null
      });
    }
    return out;
  }

  /** 位图 → 可插入的图片区（不剔除任何文字） */
  function bitmapZones(drawOps, pgW, pgH) {
    const out = [];
    const imgs = (drawOps && drawOps.images) || [];
    for (const im of imgs) {
      const b = im.box;
      if (!b || !im.obj) continue;
      const w = b.x1 - b.x0, h = b.y1 - b.y0;
      /* 过滤：小 logo、装饰性小图、整页背景 */
      if (w < 48 || h < 48 || w * h < 1500) continue;
      if (w > pgW * 0.94 || h > pgH * 0.94) continue;
      const pix = imagePixels(im.obj);
      if (!pix) continue;
      const dataUrl = pixelsToDataUrl(pix);
      if (!dataUrl) continue;
      out.push({
        x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1,
        y0down: pgH - b.y1, y1down: pgH - b.y0,
        w: Math.round(w * 10) / 10, h: Math.round(h * 10) / 10,
        dataUrl: dataUrl, kind: 'bitmap', itemSet: null
      });
    }
    return out;
  }

  /**
   * 把矢量图区光栅化。只有浏览器（有 canvas）能做；Node 下返回 false，
   * 调用方就会放弃图片、保留原来的文字（不会丢内容）。
   */
  async function rasterizeVectorZones(page, viewport, zones, pdfjs) {
    if (!zones.length || !canCanvas()) return false;
    const sc = Math.min(2.4, Math.max(1.6, 1400 / Math.max(1, viewport.width)));
    let pageCanvas = null;
    try {
      pageCanvas = document.createElement('canvas');
      pageCanvas.width = Math.ceil(viewport.width * sc);
      pageCanvas.height = Math.ceil(viewport.height * sc);
      const ctx = pageCanvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, pageCanvas.width, pageCanvas.height);
      await page.render({
        canvasContext: ctx,
        viewport: page.getViewport({ scale: sc })
      }).promise;
    } catch (e) {
      return false;
    }
    let ok = 0;
    for (const z of zones) {
      try {
        const pad = 3;
        const x0 = Math.max(0, z.x0 - pad), x1 = Math.min(viewport.width, z.x1 + pad);
        const y0 = Math.max(0, z.y0 - pad), y1 = Math.min(viewport.height, z.y1 + pad);
        const sx = Math.round(x0 * sc), sw = Math.max(2, Math.round((x1 - x0) * sc));
        const sy = Math.round((viewport.height - y1) * sc), sh = Math.max(2, Math.round((y1 - y0) * sc));
        const c = document.createElement('canvas');
        c.width = sw; c.height = sh;
        const cx = c.getContext('2d');
        cx.fillStyle = '#ffffff';
        cx.fillRect(0, 0, sw, sh);
        cx.drawImage(pageCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
        z.dataUrl = c.toDataURL('image/png');
        z.w = Math.round((x1 - x0) * 10) / 10;
        z.h = Math.round((y1 - y0) * 10) / 10;
        ok++;
      } catch (e) { /* 单块失败不影响别的 */ }
    }
    return ok > 0;
  }

  /* ---------------------------------------------------------------- 主流程 */

  /**
   * @param {File|ArrayBuffer} file
   * @param {Object} opts { pdfjs, maxPages, fileName, onProgress }
   */
  async function extractPDF(file, opts) {
    opts = opts || {};
    const pdfjs = opts.pdfjs || (typeof root !== 'undefined' && root.pdfjsLib);
    if (!pdfjs) throw new Error('缺少 pdf.js 库，无法解析 PDF');

    const data = file instanceof ArrayBuffer ? new Uint8Array(file) : await file.arrayBuffer();
    const pdf = await pdfjs.getDocument({ data: data }).promise;
    const maxPages = Math.min(pdf.numPages, opts.maxPages || 200);

    /* 图片资源池：页循环里就要往里塞（图片块只存 assetId，渲染时按 id 查） */
    const assets = [];
    const pages = [];
    for (let p = 1; p <= maxPages; p++) {
      const page = await pdf.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      let items = textContent.items
        .filter(it => it && it.str !== undefined && String(it.str).length)
        .map(it => makeItem(it, textContent.styles));
      const filtered = filterMargins(items, viewport.height, viewport.width, {
        topBand: opts.topBand, bottomBand: opts.bottomBand
      });
      // 双重文字层去重是"有风险但有用"的启发式，默认关闭，可在调用时打开
      const deduped = opts.dedupeTextLayers ? dedupeTextLayers(filtered.items) : filtered.items;
      /* y 轴方向：pdf.js 的 TextItem 不带 pageHeight 时，makeItem 保留
       * transform[5]（PDF 用户空间，y 轴向上）；只有带 pageHeight 的"合成向量"
       * 才会被换算成 y 轴向下。方向记在页上，交给 layout 决定排序方式。 */
      const yUp = !textContent.items.some(it => it && it.pageHeight != null);
      /* 表格线：MDPI/Elsevier 的三线表只有横线、没有竖线，靠"宽空档"切不开
       * 单元格（单元格里是整句长文本，没有任何稳定的空档列）。
       * 所以把页面上的横线取出来，用横线切"行带"，再在行带内按空档切单元格。
       * 取不到（纯文本 PDF、图片型 PDF）就返回 null，走原来的启发式。 */
      let rulesH = null;
      try {
        if (items.length > 20) rulesH = await pageRulesH(page, viewport, yUp, pdfjs);
      } catch (e) { rulesH = null; }
      /* ---- 图片还原：位图原样搬运；矢量图（森林图/流程图）光栅化 ---- */
      let zones = null;
      let figDbg = null;
      /* 整页旋转兜底：这一页的文字层是转 90° 的，整页出图、正文留空 */
      let fullImageZone = null;
      const rotated = rotatedShare(deduped) >= 0.7;
      /* 注意：这段必须放在 hasOps 判据**外面**。整页旋转的横版表往往整块画在
       * Form XObject 里，collectDrawOps 取不到图元，hasOps 为假，于是以前根本没
       * 走到图形识别分支，旋转文字只能被当成水平行硬排成碎片。 */
      if (opts.detectImages !== false && rotated && deduped.length >= 12) {
        try {
          const pgItems = normalizePageCoords(deduped, viewport.width, viewport.height);
          /* 页眉页脚不要烤进图里：它们是"页面家具"，Word 里另有页眉页脚区，
           * 一起截进来就会和 Word 的页眉页脚重复（实测图里印着英文 Page 5 of 10）。 */
          const H0 = viewport.height;
          const bodyOnly = pgItems.filter(function (it) {
            const flat = Math.abs(it.rot || 0) < 0.7;      // 水平的才可能是页眉页脚
            if (!flat) return true;                        // 旋转的表体一律保留
            return it.y0 > H0 * 0.05 && it.y1 < H0 * 0.95;
          });
          const z = wholePageZone(bodyOnly.length >= 6 ? bodyOnly : pgItems, viewport.width, H0);
          if (z) {
            /* Node 下没有 canvas：拿不到像素就退回普通流程（宁可乱也不丢内容） */
            await rasterizeVectorZones(page, viewport, [z], pdfjs);
            if (z.dataUrl) {
              z.assetId = core.uid('img');
              assets.push({ id: z.assetId, dataUrl: z.dataUrl, w: z.w, h: z.h, alt: '' });
              zones = [z];
              fullImageZone = z;
            }
          }
        } catch (e) { fullImageZone = null; }
      }
      if (!fullImageZone && opts.detectImages !== false && items.length > 8) {
        try {
          const drawOps = await collectDrawOps(page, pdfjs);
          const hasOps = drawOps && (drawOps.prims.length >= 6 || drawOps.images.length > 0);
          if (hasOps) {
            const bodyRef = filtered.medianSize >= 8 ? filtered.medianSize : 10.5;
            const pgItems = normalizePageCoords(deduped, viewport.width, viewport.height);
            /* 表格先用横线认出来：图形区判据要排除表格（表格数字也多，容易误判） */
            let rtDown = [];
            try {
              const rt = tablesFromRules({
                items: pgItems, rulesH: rulesH, width: viewport.width,
                height: viewport.height, yUp: yUp, bodySize: bodyRef
              });
              rtDown = (rt || []).map(function (t) {
                return yUp
                  ? { y0: viewport.height - t.bot, y1: viewport.height - t.top }
                  : { y0: t.top, y1: t.bot };
              });
            } catch (e) { rtDown = []; }
            zones = detectFigureZones(pgItems, drawOps, viewport.width, viewport.height, bodyRef, rtDown, !!opts.debugFigures);
            figDbg = detectFigureZones.last;
            /* 流程图/示意图：文字是短标签、外面一圈矩形框，光靠"零碎文字"判据
             * 会被表格挡掉，所以单开一条纯几何判据（矩形簇 + 图题）。 */
            try {
              /* 一页上已经有横线表格时不再判流程图：表格网格和流程图在几何上
               * 太像（都是"一簇矩形"），表格页整页被光栅化过一次，代价太大。 */
              /* 默认关闭：流程图聚簇目前只能覆盖左侧半个宽度（Nature Fig.1 这类
               * 跨栏流程图会被裁掉一半），半张图比没有图更误导。等簇合并做完再打开。 */
              const flow = (!opts.detectFlowFigures || rtDown.length) ? []
                : flowchartZones(pgItems, drawOps, viewport.width, viewport.height, rtDown);
              if (flow.length) zones = zones.concat(flow);
            } catch (e) {}
            /* 位图不需要判据：它本来就是图。小 logo 由 bitmapZones 内部过滤。 */
            zones = zones.concat(bitmapZones(drawOps, viewport.width, viewport.height));
            const vec = zones.filter(function (z) { return z.kind === 'vector'; });
            if (vec.length) {
              /* Node 下没有 canvas：这里只是失败，下面的 dataUrl 判空会把它们跳过，
               * 原来的文字保持不动（绝不因为出不了图就把内容删掉）。 */
              await rasterizeVectorZones(page, viewport, vec, pdfjs);
            }
            for (const z of zones) {
              /* 没有像素（Node 下没法光栅化 / 位图解码失败）就不出图，文字保持原样 */
              if (!z.dataUrl) continue;
              z.assetId = core.uid('img');
              assets.push({ id: z.assetId, dataUrl: z.dataUrl, w: z.w, h: z.h, alt: z.alt || '' });
            }          }
        } catch (e) { zones = null; if (typeof console !== 'undefined' && console.warn) console.warn('FIGERR p' + p + ': ' + (e && e.message)); }
      }
      if (fullImageZone) { zones = [fullImageZone]; }
      pages.push({
        yUp: yUp,
        rulesH: rulesH,
        number: p, width: viewport.width, height: viewport.height,
        items: fullImageZone ? [] : normalizePageCoords(deduped, viewport.width, viewport.height),
        /* 过滤前的原始项：filterMargins 会把页眉页脚当场丢掉，
         * 但我们要用它们还原 Word 的页眉页脚，所以留一份。 */
        rawItems: normalizePageCoords(items, viewport.width, viewport.height),
        medianSize: filtered.medianSize,
        droppedByMargin: filtered.dropped || 0,
        zones: zones || [],
        /* 整页旋转页：这一页只出一张图，文字层不参与正文 */
        figWhole: fullImageZone || null,
        figDebug: figDbg
      });
      if (opts.onProgress) opts.onProgress(p, maxPages);
    }

    /* ---- 第二道网：跨页重复文字（页眉/页脚/版权声明）----
     * 位置与字号都像正文的页脚（期刊名、卷期页码、DOI、CC 声明）靠
     * filterMargins 抓不到，但它们必然在多页重复出现，所以按"重复"丢弃。
     * 默认开启（opts.dropRepeatedLines !== false），可用 minRepeatPages 调整。 */
    let droppedRepeated = 0;
    /* 页眉/页脚文字：先认出来（要原样），再从正文里丢 */
    let headerFooter = { header: [], footer: [] };
    /* 至少 2 页就开始做跨页重复检测：2 页的短文（很多单篇 PDF 就 2 页）
     * 页眉页脚同样会重复，只是够不到"3 页"那个老门槛，于是期刊跑页、
     * 页脚声明全被当成正文翻进译文里（真实故障：Frontiers 2 页论文）。
     * 短文档门槛降为 2，长文档仍用 3（避免把正文里偶然重复的行误删）。 */
    const minRepeat = opts.minRepeatPages || (pages.length >= 3 ? 3 : 2);
    if (opts.dropRepeatedLines !== false && pages.length >= 2) {
      /* 用"过滤前"的项来判断重复：页眉页脚已经被 filterMargins 干掉的话，
       * 这里就什么都认不出来了（曾经就这样白忙一场）。 */
      const rawPages = pages.map(pg => ({
        number: pg.number, width: pg.width, height: pg.height,
        items: pg.rawItems || pg.items
      }));
      const repeated = findRepeatedTexts(rawPages, minRepeat, { band: opts.repeatBand });
      if (repeated.size && opts.keepHeaderFooter !== false) {
        headerFooter = collectHeaderFooter(rawPages, repeated, { band: opts.repeatBand });
      }
      if (repeated.size || (headerFooter && headerFooter.furniture && headerFooter.furniture.size)) {
        const furniture = (headerFooter && headerFooter.furniture) || null;
        for (const pg of pages) {
          const r = dropRepeatedText(pg.items, repeated, {
            pageHeight: pg.height, band: opts.repeatBand, furniture: furniture
          });
          pg.items = r.items;
          droppedRepeated += r.dropped;
        }
      }
    }

    // 正文字号 = 全篇字符数加权的中位数
    const sizeHist = new Map();
    for (const pg of pages) for (const it of pg.items) {
      const key = Math.round(it.size * 2) / 2;
      sizeHist.set(key, (sizeHist.get(key) || 0) + it.str.length);
    }
    const bodySize = (() => {
      let best = 10.5, bestN = -1;
      for (const [s, n] of sizeHist) {
        // 只考虑 7~20pt 之间的字号，避免被大标题或小注脚带偏
        if (s < 7 || s > 20) continue;
        if (n > bestN) { bestN = n; best = s; }
      }
      return best;
    })();

    const blocks = [];
    /* 每页的"版式诊断信息"：行聚类结果与分栏推断。
     * 这是定位"阅读顺序错乱/句子被截断"问题的关键证据，
     * 之前没有保留，导致诊断报告里 pages 为空、无法定位问题。 */
    const pageMeta = [];
    /* 这一页的内容是否"填满了版面"（见下方调用处的说明）。
     * 必须定义在 forEach 之前——否则 const 的暂时性死区会抛
     * "Cannot access 'pageFilled' before initialization"。 */
    const pageFilled = (its, h) => {
      let lo = Infinity, hi = -Infinity;
      for (const it of its) {
        if (it.y0 < lo) lo = it.y0;
        if (it.y1 > hi) hi = it.y1;
      }
      if (!isFinite(lo) || !isFinite(hi)) return true;
      return (hi - lo) >= h * 0.62;
    };
    pages.forEach(function (pg, pageIdx) {
      /* 临时排查：作者行/段尾"丢字"。用 URL 加 &dbg=1 打开。 */
      const DBG_P1 = (typeof location !== 'undefined' && /[?&]dbg=1/.test(location.search)) ||
        (typeof process !== 'undefined' && process.env && process.env.DBG_TB);
      const cntB = (arr) => (arr || []).filter(function (i) { return /Berntsen/.test(i.str || ''); }).length;
      if (DBG_P1 && pageIdx === 0) console.log('[P1] start items=' + pg.items.length + ' berntsen=' + cntB(pg.items));
      /* 整页旋转（横版大表）：只留一张整页图，别让旋转文字碎片混进正文 */
      if (pg.figWhole) {
        const z = pg.figWhole;
        blocks.push({
          id: core.uid('b'), type: 'image', assetId: z.assetId,
          w: z.w, h: z.h, align: 'center', caption: '', alt: ''
        });
        if (opts.keepPageBreaks && pageIdx < pages.length - 1) {
          blocks.push({ id: core.uid('b'), type: 'pagebreak' });
        }
        pageMeta.push({
          number: pg.number, width: pg.width, height: pg.height,
          columns: [], lines: [], lineCount: 0, wholeImage: true,
          yUp: pg.yUp !== false, yTop: 0,
          zones: [{ kind: 'vector', x0: Math.round(pg.figWhole.x0), x1: Math.round(pg.figWhole.x1),
            y0: Math.round(pg.figWhole.y0down), y1: Math.round(pg.figWhole.y1down),
            lines: 0, graphic: 0, has: !!pg.figWhole.dataUrl }]
        });
        return;
      }
      if (!pg.items.length) {
        pageMeta.push({ number: pg.number, width: pg.width, height: pg.height, columns: [], lines: [], lineCount: 0, yUp: pg.yUp !== false, yTop: 0 });
        return;
      }
      /* 通栏大标题（字号 > 正文 1.55 倍）先摘出来单独成块，不参与分栏判断。
       * 期刊首页的大标题横跨整版，任何按 x 的分栏判据都会把它切开：
       * 24~26pt 的字距本身就比 10pt 正文的词距宽，分栏/拆行逻辑会把一句话切成
       * "IVF versus " / "ICSI" / " in patients without" 几块，再分到左右两栏。
       * 摘出来之后：标题是一整行 heading，正文照常分栏。 */
      const dispBlocks = [];
      const dispGeom = [];
      (function pullDisplayText() {
        const big = pg.items.filter(function (it) { return (it.size || 0) > bodySize * 1.55 && it.str && it.str.trim(); });
        if (!big.length) return;
        const rows = [];
        for (const it of big.slice().sort(function (a, b) { return (b.y0 - a.y0) || (a.x0 - b.x0); })) {
          const sz = it.size || 10;
          let row = null;
          for (const r of rows) {
            if (Math.abs(r.size - sz) < 2 && Math.abs(r.y0 - it.y0) < sz * 0.6) { row = r; break; }
          }
          if (!row) { row = { y0: it.y0, size: sz, items: [] }; rows.push(row); }
          row.items.push(it);
        }
        rows.sort(function (a, b) { return b.y0 - a.y0; });
        const drop = new Set();
        const dispLines = [];
        for (const r of rows) {
          r.items.sort(function (a, b) { return a.x0 - b.x0; });
          /* pdf.js 常把每个单词拆成独立 item，item.str 里不带空格，
           * 直接 join 会得到 "IVFversusICSIinpatientswithout"。按字距补空格。 */
          let txt = '', prevX1 = null;
          for (const i of r.items) {
            /* 大字号行里单词间距只有 1~2pt，按"任何可见空隙就补空格"处理；
             * 连续中文之间不补空格（中文正文本来就不分词空格）。 */
            const prevCh = txt.slice(-1);
            const nextCh = (i.str || '').slice(0, 1);
            const cjk = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
            if (prevX1 != null && (i.x0 - prevX1) > 1.0 && !(cjk.test(prevCh) && cjk.test(nextCh))) txt += ' ';
            txt += i.str;
            prevX1 = i.x1;
          }
          txt = txt.replace(/\s+/g, ' ').trim();
          if (txt.replace(/\s/g, '').length < 2) continue;
          dispLines.push({ y0: r.y0, size: r.size, txt: txt, items: r.items });
        }
        /* 多行大标题必须合成一段再送翻译：Nature Medicine 的 26pt 标题折成三行，
         * 逐行翻会得到"IVF 与 ICSI 在不伴 的 患者中的比较"，语义全断
         * （真实故障，用户圈出来的第一条）。折行判据：同一字号、行距紧、
         * 上一行结尾是虚词/没有句末标点、下一行以小写或续写词开头。 */
        const FUNC_TAIL = /(?:^|\s)(of|the|and|in|on|for|with|without|to|a|an|by|at|from|as|或|与|和|的)$/i;
        const merged = [];
        for (const L of dispLines) {
          const p = merged[merged.length - 1];
          const gap = p ? (p.y0 - L.y0) : 0;
          const canJoin = !!p && Math.abs(p.size - L.size) < 1.5 && gap > 0 && gap < L.size * 1.55 &&
            !/[.:;!?。；]$/.test(p.txt) && (FUNC_TAIL.test(p.txt) || /^[a-z(]/.test(L.txt)) &&
            (p.txt + ' ' + L.txt).length <= 200;
          if (canJoin) {
            p.txt = (p.txt + ' ' + L.txt).replace(/\s+/g, ' ').trim();
            p.items = p.items.concat(L.items);
            p.y0 = L.y0;
          } else {
            merged.push({ y0: L.y0, size: L.size, txt: L.txt, items: L.items.slice() });
          }
        }
        for (const r of merged) {
          r.items.forEach(function (i) { drop.add(i); });
          /* 原位 PDF 路线只读 pageMeta，必须把被抽走的大字号行的原始几何
           * 一并带出去（y 按本页原始方向：yUp 页 y1 是顶、yDown 页 y0 是顶）。 */
          const xs = r.items.map(function (i) { return i.x0; });
          const xe = r.items.map(function (i) { return i.x1; });
          const yTopRaw = (pg.yUp === false) ? Math.min.apply(null, r.items.map(function (i) { return i.y0; }))
            : Math.max.apply(null, r.items.map(function (i) { return i.y1; }));
          const yBotRaw = (pg.yUp === false) ? Math.max.apply(null, r.items.map(function (i) { return i.y1; }))
            : Math.min.apply(null, r.items.map(function (i) { return i.y0; }));
          dispGeom.push({
            x0: Math.min.apply(null, xs), x1: Math.max.apply(null, xe),
            yTopRaw: yTopRaw, yBotRaw: yBotRaw, size: r.size, txt: r.txt
          });
          dispBlocks.push({
            id: core.uid('b'), type: 'heading', size: Math.round(r.size * 10) / 10,
            runs: [{ t: r.txt, b: false, i: false }]
          });
        }
        if (drop.size) pg.items = pg.items.filter(function (it) { return !drop.has(it); });
      })();
      if (DBG_P1 && pageIdx === 0) console.log('[P1] afterDisplay items=' + pg.items.length + ' berntsen=' + cntB(pg.items));
      /* 拆"跨栏拼接行"的空档阈值：期刊双栏中缝通常只有 10~15pt，默认 20pt 拆不开，
       * 于是左右两栏同一基线上的行被并成一条 522pt 宽的行，整页退化成单栏、
       * 标题被栏缝切碎（真实故障：Nature Medicine 首页）。10pt 仍在正常词距
       * （常 2~6pt）之上，不会把一句话拆散。 */
      let regions = layout.analyzePage(pg.items, { yUp: pg.yUp !== false, wideGap: 10 });
      if (dispBlocks.length) blocks.push.apply(blocks, dispBlocks);
      /* 版式自适应兜底：真两栏是"左右分开"的，横向不会互相压住。若识别出的区域
       * 横向大量重叠，说明这页被按缩进竖着切碎了（BMC 首页摘要框、各种不齐的
       * 左缩进都会触发），再按分栏排就会让文字互相穿插 —— 这时退回单栏阅读顺序。 */
      if (regions && regions.length > 1) {
        const bx = (r) => (r.span && r.span.width ? r.span : (r.box || { x0: 0, x1: pg.width }));
        let overlapPairs = 0, disjointPairs = 0;
        for (let i = 0; i < regions.length; i++) {
          for (let j = i + 1; j < regions.length; j++) {
            const a = bx(regions[i]), b = bx(regions[j]);
            const ov = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
            const narrow = Math.min(a.x1 - a.x0, b.x1 - b.x0);
            if (narrow > 0 && ov > narrow * 0.4) overlapPairs++;
            else if ((b.x0 - a.x1) > -2 || (a.x0 - b.x1) > -2) disjointPairs++;
          }
        }
        /* 判"假分栏"：没有任何一对区域是左右分开的，却有互相压住的 —— 典型是
         * 单栏页面被按缩进竖切成几条。真两栏至少有一对是左右分开的（标题带压住
         * 两栏也没关系，栏与栏之间总是分开的），所以这个判据不会误伤正常版式。 */
        const fake = overlapPairs > 0 && disjointPairs === 0 && regions.length >= 3;
        if (fake) {
          const raw = layout.groupLines(pg.items) || [];
          /* groupLines 按 y0 升序；本页若 y 轴向上（yUp），阅读顺序要反过来 */
          const olines = (pg.yUp === false) ? raw : raw.slice().sort(function (a, b) { return b.y0 - a.y0; });
          let lx0 = Infinity, lx1 = -Infinity;
          for (const l of olines) { if (l.x0 < lx0) lx0 = l.x0; if (l.x1 > lx1) lx1 = l.x1; }
          if (!isFinite(lx0)) { lx0 = 0; lx1 = pg.width; }
          regions = [{
            lines: olines, items: pg.items, spanning: true, depth: 0, rawSpace: true,
            box: { x0: lx0, x1: lx1, y0: 0, y1: pg.height },
            span: { x0: lx0, x1: lx1, width: Math.max(0, lx1 - lx0) },
            columns: [{ lines: olines }]
          }];
        }
      }
      /* 汇总本页所有区域的行与分栏，供诊断使用。
       * 注意：layout 的行对象字段是 x0/y0/x1/y1（不是 x/y/leftEdge），
       * 之前取错字段导致诊断报告里所有坐标都是 0。 */
      const allLines = [];
      (regions || []).forEach(r => {
        (r.lines || []).forEach(ln => {
          const x0 = (ln.x0 != null) ? ln.x0 : (ln.leftEdge != null ? ln.leftEdge : null);
          const x1 = (ln.x1 != null) ? ln.x1 : (x0 != null ? x0 : null);
          /* 表格行/多列行：从行内 items 的 x 间隙提取单元格（segs）。
           * 用途：原位 PDF 路线把每格当独立块翻译并放回原格，保住列对齐。
           * 判据：间隙 ≥ max(4.5, 0.8×字号) 算新格；≥3 格，或 2 格但最大
           * 间隙 ≥ max(10, 1.8×字号)。普通正文单词间隙远小于此，不会误拆。
           * 栏缝强制断格：同一基线上侧栏与主栏被 groupLines 并成一条跨栏行
           * （真实故障：Frontiers 侧栏 ACCEPTED/PUBLISHED 与主栏正文/作者行
           * 同基线粘连），栏缝只有 4~15pt 拆不开。凡 items 间隙跨过区域盒子
           * 之间的栏缝（沟宽 2~60pt），强制开新格；发生过强制断格即接受 segs，
           * 即使只拆出 2 格。 */
          let segs = null;
          const lnItems = (ln.items || []).filter(i => i && i.str != null && String(i.str).trim() !== '').slice().sort((a, b) => a.x0 - b.x0);
          if (lnItems.length > 1) {
            const size = ln.size || 10;
            const gapTh = Math.max(4.5, size * 0.8);
            const gutters = [];
            if (regions && regions.length > 1) {
              const bxr = (r) => (r.span && r.span.width ? r.span : (r.box || null));
              const boxes = regions.map(bxr).filter(function (b) {
                return b && (b.x1 - b.x0) >= 40;
              }).sort((a, b) => a.x0 - b.x0);
              for (let i = 0; i + 1 < boxes.length; i++) {
                const g = boxes[i + 1].x0 - boxes[i].x1;
                if (g >= 2 && g <= 60) gutters.push({ a: boxes[i].x1, b: boxes[i + 1].x0 });
              }
            }
            const cells = [];
            let cur = null, maxGap = 0, forced = 0;
            for (const it of lnItems) {
              if (cur) {
                const g = it.x0 - cur.x1;
                if (g > maxGap) maxGap = g;
                let cut = g >= gapTh;
                if (!cut) {
                  for (const gu of gutters) {
                    if (cur.x1 <= gu.a + 0.5 && it.x0 >= gu.b - 0.5) { cut = true; forced++; break; }
                  }
                }
                if (cut) { cells.push(cur); cur = null; }
              }
              if (!cur) cur = { x: it.x0, x1: it.x1, t: String(it.str) };
              else { if (it.x1 > cur.x1) cur.x1 = it.x1; cur.t += String(it.str); }
            }
            if (cur) cells.push(cur);
            const bigGap = maxGap >= Math.max(10, size * 1.8);
            if (forced > 0 || cells.length >= 3 || (cells.length === 2 && bigGap)) {
              segs = cells.map(c => ({
                x: Math.round(c.x * 10) / 10,
                x1: Math.round(c.x1 * 10) / 10,
                t: c.t
              }));
            }
          }
          allLines.push({
            x: x0 == null ? null : Math.round(x0 * 10) / 10,
            x1: x1 == null ? null : Math.round(x1 * 10) / 10,
            y: Math.round(((ln.y0 != null ? ln.y0 : (ln.y || 0))) * 10) / 10,
            size: ln.size,
            text: String(ln.text || (ln.items ? ln.items.map(i => i.str).join('') : '')).slice(0, 400),
            segs: segs,
            region: { x0: Math.round(r.box.x0), x1: Math.round(r.box.x1), spanning: !!r.spanning }
          });
        });
      });
      pageMeta.push({
        number: pg.number,
        width: pg.width,
        height: pg.height,
        /* 行 y 坐标的口径（render-pdf-inplace 靠它还原页面位置）：
         *   yUp=false → 行已是页面 y 向下坐标，偏移 0；
         *   yUp=true  → analyzePage 用"内容最高项 y1"当锚点翻转（layout.js:637），
         *               行 y 从内容顶算起，页面偏移 = height - yTop。 */
        yUp: pg.yUp !== false,
        yTop: pg.yUp !== false ? pg.items.reduce(function (m, i) { return Math.max(m, i.y1 || 0); }, 0) : 0,
        columns: (regions || []).map(r => ({
          x: Math.round(r.box.x0),
          x1: Math.round(r.box.x1),
          spanning: !!r.spanning,
          lineCount: (r.lines || []).length
        })),
        lines: allLines,
        lineCount: allLines.length,
        /* 被 pullDisplayText 抽走的大字号行（标题/章节题），带原始几何，
         * 原位 PDF 路线靠它补译标题（否则底图英文标题直接露出）。 */
        display: (dispGeom || []).map(d => ({
          x0: Math.round(d.x0 * 10) / 10, x1: Math.round(d.x1 * 10) / 10,
          yTopRaw: Math.round(d.yTopRaw * 10) / 10, yBotRaw: Math.round(d.yBotRaw * 10) / 10,
          size: d.size, txt: d.txt.slice(0, 400)
        })),
        /* 图片区（诊断用）：矩形 + 认出来的行数 + 矢量图元数 */
        zones: (pg.zones || []).map(z => ({
          kind: z.kind, x0: Math.round(z.x0), x1: Math.round(z.x1),
          y0: Math.round(z.y0down), y1: Math.round(z.y1down),
          lines: z.lineCount, graphic: z.graphic, has: !!z.dataUrl
        })),
        fig: pg.figDebug || null,
        /* 原始文字项的坐标直方图：用来判断"中缝在哪、为什么两栏没切开"。
         * 只记 x 起点的分布与样例，体积可控。 */
        itemCount: pg.items.length,
        xHistogram: (function () {
          const h = {};
          for (const it of pg.items) h[Math.floor(it.x0 / 20) * 20] = (h[Math.floor(it.x0 / 20) * 20] || 0) + 1;
          return h;
        })(),
        itemSamples: (function () {
          /* 每隔若干项取一个样本（带 x0/x1/y0/size），最多 60 条 */
          const step = Math.max(1, Math.floor(pg.items.length / 60));
          const out = [];
          for (let i = 0; i < pg.items.length && out.length < 60; i += step) {
            const it = pg.items[i];
            out.push({
              x: Math.round(it.x0 * 10) / 10, x1: Math.round(it.x1 * 10) / 10,
              y: Math.round(it.y0 * 10) / 10, size: Math.round((it.size || 0) * 10) / 10,
              s: String(it.str || '').slice(0, 40)
            });
          }
          return out;
        })()
      });
      // 同一"栏带"内的区域（左栏/右栏）合并成一个分栏容器，输出时才能保住双栏版式
      /* 有表格线的页（期刊三线表）：先把表格按横线整块还原，正文只保留表格
       * 之外的行，再按"表格上方 → 表格 → 表格下方"的顺序拼回去。 */
      const ruleTables = tablesFromRules(pg);
      if (typeof process !== 'undefined' && process.env && process.env.DBG_TB) {
        console.error('[TB] page=' + ((pg.pageNo != null ? pg.pageNo : (pages.indexOf(pg) + 1))) +
          ' rules=' + ((pg.rulesH || []).length) + ' tables=' + ((ruleTables || []).length));
        for (const t of ruleTables || []) {
          console.error('  [TB] cols=' + t.colCount + ' rows=' + t.grid.length +
            ' top=' + Math.round(t.top) + ' bot=' + Math.round(t.bot) +
            ' walls=' + (t.walls || []).map(function (w) { return Math.round(w); }).join(',') +
            ' cells0=' + t.grid.slice(0, 3).map(function (r) {
              return r.map(function (c) { return c && c.items ? String(c.items[0].str || '').slice(0, 8) : '·'; }).join('/');
            }).join(' | '));
        }
      }
      /* 图片区：这一页识别出来的图（矢量光栅化 / 位图）。
       * 图片块只存 assetId + 显示尺寸，真正的像素在 assets 里。 */
      /* dryFigures：Node 侧调试用 —— 没有像素也当成"有图"走一遍归属/剔除逻辑，
       * 这样不装 canvas 也能验证图片块该出现在哪一段之前。默认关闭。 */
      const pgZones = (pg.zones || []).filter(function (z) {
        return z && (z.assetId || opts.dryFigures);
      });
      /* 认领图区只能靠几何，不能靠对象引用：layout.analyzePage 会把每个
       * item 克隆一份再翻 y（见 layout.js 的 yUp 分支），region.lines 里
       * 的 item 和图区建立时那批已经不是同一个对象，Set.has 恒为 false。 */
      const yUpPage = pg.yUp !== false;
      /* 两套坐标要分清：analyzePage 出来的区域行永远是 y 轴向下（yUp 页面
       * 在布局里翻过一次），而"假区域"用的是 groupLines(pg.items) 的原始
       * 坐标（y 轴向上）；pg.items 本身也是原始坐标。 */
      /* analyzePage 翻 y 轴时用的是"本页内容底边"(max y1)，不是页高，所以区域
       * 行的 y 被整体挪了一段：区域 y + yShift = 页面 y（向下）。不补这段偏移，
       * 图区和区域行永远差着页眉页脚那么一截，认领和剔除都会漏。 */
      let pgContentBottom = 0;
      for (const it of pg.items) if (it.y1 > pgContentBottom) pgContentBottom = it.y1;
      if (!(pgContentBottom > 0)) pgContentBottom = pg.height;
      /* 合成页（yUp:false）本来就没翻过，不需要补偿 */
      const yShift = (pg.yUp === false) ? 0 : (pg.height - pgContentBottom);
      const inZoneItem = function (it, region) {
        const raw = !!(region && region.rawSpace);
        const cx = (it.x0 + it.x1) / 2;
        let cy = (it.y0 + it.y1) / 2;
        if (!raw) cy += yShift;                    // 区域坐标 → 页面坐标
        const spaceUp = raw && yUpPage;
        for (const z of pgZones) {
          if (cx < z.x0 - 3 || cx > z.x1 + 3) continue;
          const ya = (spaceUp ? z.y0 : z.y0down) - 3;
          const yb = (spaceUp ? z.y1 : z.y1down) + 3;
          if (cy >= ya && cy <= yb) return z;
        }
        return null;
      };
      const imageBlockOf = (z) => ({
        id: core.uid('b'), type: 'image', assetId: z.assetId,
        w: z.w, h: z.h, align: 'center', caption: '', alt: z.alt || ''
      });
      /* 这一页所有"参与者"的排序 key 统一用 **y 轴向下** 的页面坐标：
       * 小的 key = 页面上方。区域 box、图区的 y0down/y1down 都已经是这个空间，
       * 表格要自己从 y-up 换算（height - bot = 上沿的 y-down）。
       * 以前区域 key 用 -cy、表格用 -bot（y-up），两套空间混着比，表题被排到
       * 表格后面就是这么来的（Nature Table 1 实测）。 */
      const zoneKey = (z) => (z.y0down + z.y1down) / 2;
      if (ruleTables && ruleTables.length) {
        /* 先把"真能出块"的表算出来：空表格（首页日期框那种 1×11 空格子）
         * 会在 tableToIR 里被丢掉，它的区域**不能**再从正文里排除 ——
         * 否则那块文字既没进表、也没进正文，整段人间蒸发（Nature 首页作者行
         * 就是这么丢的：作者行落在伪表格的 top..bot 之间）。 */
        const effTables = [];
        for (const t of ruleTables) {
          const block = tableToIR(t, bodySize);
          if (block) effTables.push({ t: t, block: block });
        }
        /* 判定"在表内"必须同时看 y 和 x：并排两张表时，左表的 y 区间几乎
         * 覆盖整页高度，只按 y 判会把右栏正文整段当成"表内文字"，于是既没进
         * 表、也没进正文 —— Nature 第 3 页右栏开头那段
         * "The secondary analysis showed…" 就是这样消失的。 */
        const inTable = (it) => effTables.some(function (p) {
          const t = p.t;
          if (it.y0 < t.top - 1 || it.y0 > t.bot + 1) return false;
          const cx = ((it.x0 || 0) + (it.x1 || it.x0 || 0)) / 2;
          return cx >= (t.x0 || 0) - 2 && cx <= (t.x1 || 0) + 2;
        });
        const outside = pg.items.filter(it => !inTable(it) && !inZoneItem(it, { rawSpace: true }));
        if (DBG_P1 && pageIdx === 0) console.log('[P1] outside items=' + outside.length + ' berntsen=' + cntB(outside) + ' inTable=' + cntB(pg.items.filter(inTable)) + ' inZone=' + cntB(pg.items.filter(function (it) { return inZoneItem(it, { rawSpace: true }); })));
        const regs = outside.length ? layout.analyzePage(outside, { yUp: pg.yUp !== false, wideGap: 10 }) : [];
        if (DBG_P1 && pageIdx === 0) {
          let cb = 0;
          for (const r of regs) for (const l of (r.lines || [])) for (const i of (l.items || [])) if (/Berntsen/.test(i.str || '')) cb++;
          console.log('[P1] regs=' + regs.length + ' berntsenInRegs=' + cb);
          for (let ri = 0; ri < regs.length; ri++) {
            console.log('[P1] reg' + ri + ' y=' + Math.round((regs[ri].box || {}).y0 || 0) + ' lines=' + (regs[ri].lines || []).length);
            (regs[ri].lines || []).slice(0, 8).forEach(function (l, li) {
              console.log('[P1]   L' + li + ' y=' + Math.round(l.y0 || 0) + ' ' + JSON.stringify((l.items || []).map(function (i) { return i.str; }).join('').slice(0, 60)));
            });
            const segs = (regs[ri].lines || []).length ? segmentTableAndText(regs[ri].lines) : [];
            console.log('[P1]   segs=' + segs.map(function (s) {
              try {
                if (s.kind === 'table') {
                  const g = (s.table && s.table.grid) || [];
                  return 'table:' + g.length + 'x' + ((g[0] || []).length) + ' cells=' + g.slice(0, 2).map(function (r) {
                    return r.map(function (c) { return c && c.items ? (c.items.length + 'i') : 'noitems'; }).join('/');
                  }).join('|');
                }
                return 'text:' + String((s.lines || []).map(function (l) { return (l.items || []).map(function (i) { return i.str; }).join(''); }).join(' ')).slice(0, 30);
              } catch (e) { return 'ERR ' + e.message; }
            }).join(' || '));
          }
        }
        const parts = [];
        for (const r of regs) {
          const bs = flatBlocksOf([r], bodySize);
          if (!bs.length) continue;
          const cy = ((r.box && r.box.y0 != null ? r.box.y0 : 0) + (r.box && r.box.y1 != null ? r.box.y1 : 0)) / 2;
          /* 一个区域可能同时包含"表格上方的表题"和"表格下方的正文"，
           * 用区域中心当一个 key 会把表题甩到表格后面。逐块按自己的首行 y 排。 */
          for (const b of bs) {
            parts.push({ key: (typeof b._y === 'number' ? b._y : cy), blocks: [b] });
          }
        }
        for (const p of effTables) {
          const t = p.t;
          const block = p.block;
          /* 按"表格上沿"排，不按中心 y：并排两张表的中心 y 恰好错开，
           * 用中心会把右表排到左表前面（Nature Table 1 实测）。同高时按 x。 */
          const y = pg.yUp !== false ? (pg.height - t.bot) : t.top;
          parts.push({ key: y, key2: (t.x0 || 0), blocks: [block] });
        }
        for (const z of pgZones) {
          if (z.used) continue;
          z.used = true;
          parts.push({ key: zoneKey(z), blocks: [imageBlockOf(z)] });
        }
        parts.sort((a, b) => {
          const d = a.key - b.key;
          if (Math.abs(d) > 2) return d;
          return (a.key2 || 0) - (b.key2 || 0);
        });
        for (const pt of parts) blocks.push.apply(blocks, pt.blocks);
        if (typeof process !== 'undefined' && process.env && process.env.DBG_TB) {
          console.error('  [ORD] page=' + (pageIdx + 1) + ' ' + parts.map(function (p) {
            const b0 = p.blocks[0];
            const s = b0 && (b0.type === 'table' ? ('TABLE ' + ((b0.rows || []).length) + 'x' + (b0.cols || b0.colCount || '')) : String(b0.text || '').slice(0, 14));
            return Math.round(p.key) + ':' + s;
          }).join(' | '));
        }
        if (opts.keepPageBreaks && pageIdx < pages.length - 1 && blocks.length && pageFilled(pg.items, pg.height)) {
          blocks.push({ id: core.uid('b'), type: 'pagebreak' });
        }
        return;
      }
      let pendingBand = null;
      /* 一栏的"真实左右边界"。
       * 直接用 min(x0)/max(x1) 会被一两类"从页面左边缘一直排到右缘"的行拖坏
       * （期刊首页的页眉跑页、底部脚注、Abbreviations 声明都这样），
       * 于是窄侧栏 + 宽正文栏会被误判成"通栏"而拍平 —— 这正是
       * 「左右比例有欠缺」的根因。这里改用行左起点的众数定位栏的左边界，
       * 再取这些行的右端点 90 分位数作右边界。 */
      /* 区域在阅读方向上的纵向范围（yUp 时 y 越大越靠上，取 min/max 即可）。
       * 用来区分"并排两栏"（纵向重叠）与"上下堆叠的版带"（纵向不重叠）。 */
      const regionBandY = (region) => {
        let lo = Infinity, hi = -Infinity;
        for (const l of (region && region.lines) || []) {
          const a = (typeof l.y0 === "number") ? l.y0 : l.y;
          const b = (typeof l.y1 === "number") ? l.y1 : l.y;
          if (typeof a === "number" && a < lo) lo = a;
          if (typeof b === "number" && b > hi) hi = b;
        }
        if (!isFinite(lo) || !isFinite(hi)) return [0, 0];
        return [lo, hi];
      };
      const columnSpan = (region) => {
        if (region && region.span && region.span.width > 0) return region.span;
        if (layout && layout.robustSpan) return layout.robustSpan(region.lines || []);
        return { x0: region.box.x0, x1: region.box.x1, width: region.box.x1 - region.box.x0 };
      };
      /* 期刊首页常在左栏底部放一小块"通讯作者邮箱 + 作者单位"，字号明显更小。
       * 按栏阅读顺序会把它插在正文中间，读起来断开；这里把它挪到最后一栏末尾
       * （视觉上仍在页脚附近，阅读顺序才连得上）。顺带丢掉孤零零的页码碎片。 */
      const tidyGroups = (groups) => {
        const notes = [];
        const textOf = (b) => core.normSpace(core.runsToText(b.runs || []));
        /* 先看这一带有几个"明显是注"的块（含邮箱 / 以 * † ‡ § 数字开头）：
         * 一旦有，这一带的小字块就都算注（单位名称常常跟编号被拆成两块）。 */
        let noteHits = 0;
        /* 只有"像注"的块才算注：邮箱、以 *†‡§ 开头、以数字编号开头的单位行。
         * 之前是"只要这一带有任何一个注，就把这一带所有小字块都挪走"，
         * 结果窄侧栏里的 EDITED BY / REVIEWED BY / CITATION 这类小字标签被当作注
         * 挪到最后一栏，和它们的值分了家（真实故障：Frontiers 首页侧栏标签全跑到正文栏底部）。 */
        const isNoteText = (t) => /@/.test(t) || /^[*\u2020\u2021\u00a7]/.test(t) ||
          /^\d+\s*[A-Z\u4e00-\u9fff]/.test(t) ||
          /^(University|Department|College|Institute|Hospital|School|Laboratory|Center|Centre)\b/i.test(t);
        groups.forEach(function (g) {
          (g.blocks || []).forEach(function (b) {
            const t = textOf(b);
            if (!t || b.type !== 'paragraph') return;
            if ((b.size || bodySize) <= bodySize * 0.9 && isNoteText(t)) noteHits++;
          });
        });
        groups.forEach(function (g) {
          const keep = [];
          (g.blocks || []).forEach(function (b) {
            /* 只有段落才参与"注块"判断；表格/图片/标题必须原样保留
             * （表格的文字在单元格里，runs 为空，误判会把整张表丢掉）。 */
            if (!b || b.type !== 'paragraph') { keep.push(b); return; }
            const t = textOf(b);
            if (!t) return;
            if (/^[\d\s.\-–—]+$/.test(t) && (b.size || 0) <= bodySize * 0.8) return;
            const small = (b.size || bodySize) <= bodySize * 0.9;
            const looksNote = noteHits > 0 && b.type === 'paragraph' && small && isNoteText(t);
            if (looksNote) { notes.push(b); return; }
            keep.push(b);
          });
          g.blocks = keep;
        });
        if (notes.length) {
          const last = groups[groups.length - 1];
          if (last) last.blocks = (last.blocks || []).concat(notes);
        }
        return groups.filter(function (g) { return (g.blocks || []).length; });
      };
      const flushBand = () => {
        if (!pendingBand) return;
        if (pendingBand.groups.length === 1) blocks.push(...pendingBand.groups[0].blocks);
        else {
          const groups = tidyGroups(pendingBand.groups);
          if (!groups.length) { pendingBand = null; return; }
          if (groups.length === 1) blocks.push(...groups[0].blocks);
          else blocks.push({ id: core.uid('c'), type: 'container', columns: groups,
            left: Math.round((pendingBand.x0 || 0) * 10) / 10,
            right: Math.round((pendingBand.x1 || 0) * 10) / 10 });
        }
        pendingBand = null;
      };
      /* ---- 页级认领图区 ----
       * 一张森林图的文字会被 layout 切成好几块区域（左标签、中间图形、
       * 右侧数字各成一栏），所以"哪个区域认领就只在那个区域剔除"是不够的：
       * 其余区域照样会把图里的字排成正文。这里先在页级决定这张图算不算数、
       * 由哪个区域负责出图，然后在每个区域里都剔除图区内的字。 */
      const claimedZones = [];
      const zoneOwner = new Map();
      const zoneHits = function (z, region) {
        if (!z.itemSet || !z.itemSet.size) return -1;
        let n = 0;
        for (const ln of (region.lines || [])) {
          for (const it of (ln.items || [])) if (inZoneItem(it, region) === z) n++;
        }
        return n;
      };
      for (const z of pgZones) {
        if (z.used) continue;
        const isBitmap = !(z.itemSet && z.itemSet.size);
        let total = 0;
        for (const r of regions) { const n = zoneHits(z, r); if (n > 0) total += n; }
        /* 命中的字太少说明这块"图区"压到的其实是正文，宁可不插图也不能吞字 */
        if (!isBitmap && total < Math.max(2, Math.ceil(z.itemSet.size * 0.25))) continue;
        z.used = true;
        claimedZones.push(z);
        let best = 0, bestHit = -1;
        if (isBitmap) {
          const cxz = (z.x0 + z.x1) / 2;
          for (let k = 0; k < regions.length; k++) {
            const bx0 = (regions[k].box && regions[k].box.x0 != null) ? regions[k].box.x0 : 0;
            const bx1 = (regions[k].box && regions[k].box.x1 != null) ? regions[k].box.x1 : pg.width;
            if (cxz >= bx0 - 8 && cxz <= bx1 + 8) { best = k; break; }
          }
        } else {
          for (let k = 0; k < regions.length; k++) {
            const n = zoneHits(z, regions[k]);
            if (n > bestHit) { bestHit = n; best = k; }
          }
        }
        zoneOwner.set(z, best);
      }
      if (opts.debugFigures) {
        console.warn('FIGCLAIM p' + pg.number + ' zones=' + claimedZones.length + '/' + pgZones.length +
          ' owner=' + claimedZones.map(function (z) { return zoneOwner.get(z); }).join(','));
        for (const z of claimedZones) {
          console.warn('ZONE p' + pg.number + ' x' + Math.round(z.x0) + '-' + Math.round(z.x1) +
            ' ydown' + Math.round(z.y0down) + '-' + Math.round(z.y1down) + ' yup' + Math.round(z.y0) + '-' + Math.round(z.y1));
        }
        console.warn('SHIFT p' + pg.number + ' h=' + Math.round(pg.height) + ' bottom=' + Math.round(pgContentBottom) +
          ' shift=' + Math.round(yShift) + ' yUp=' + (pg.yUp !== false) + ' items=' + pg.items.length);
        for (const r of regions) {
          for (const ln of (r.lines || [])) {
            for (const it of (ln.items || [])) {
              if (!/ART type|Study|Weight|logRR|Heterogeneity/.test(it.str || '')) continue;
              console.warn('IT p' + pg.number + ' "' + String(it.str).slice(0, 14) + '" x' + Math.round(it.x0) + '-' +
                Math.round(it.x1) + ' y' + Math.round(it.y0) + '-' + Math.round(it.y1) + ' raw=' + !!r.rawSpace +
                ' in=' + (inZoneItem(it, r) ? 'Y' : 'N'));
            }
          }
        }
        figClaims.push({ page: pg.number, claimed: claimedZones.length, all: pgZones.length,
          owner: claimedZones.map(function (z) { return zoneOwner.get(z); }) });
      }
      let regionIdx = -1;
      regions.forEach(function (region) {
        regionIdx++;
        const regionBlocks = [];
        const myZones = claimedZones.filter(function (z) { return zoneOwner.get(z) === regionIdx; });
        /* 这一栏里挂了"通栏图"（宽过半页）：这张图不可能放进栏里，缩窄它等于把图
         * 压成邮票。整栏改按通栏处理，图按原尺寸出，栏内的字平铺（宁可丢双栏，
         * 也不把整幅图缩成一小块）。 */
        if (myZones.some(function (z) { return (z.x1 - z.x0) > pg.width * 0.6; })) region.spanning = true;
        let zoneLines = region.lines;
        if (claimedZones.length) {
          const mine = new Set(claimedZones);
          zoneLines = [];
          for (const ln of (region.lines || [])) {
            const kept = (ln.items || []).filter(function (it) {
              const z = inZoneItem(it, region);
              return !(z && mine.has(z));
            });
            if (!kept.length) continue;
            zoneLines.push(Object.assign({}, ln, { items: kept }));
          }
        }
        /* 图片按 y 插入：一行一行往上读，遇到图就先出图。
         * 图区是页面坐标，分段行是区域坐标，比较前统一换到区域坐标。 */
        const zoneTopRegion = function (z) { return z.y0down - yShift; };
        const zq = myZones.slice().sort(function (a, b) { return zoneTopRegion(a) - zoneTopRegion(b); });
        /* 栏里的图不能按整页宽画：Word 不会等比缩小，图会顶出栏外把版心撑歪。
         * 这里按本栏宽度等比缩一次，交给 render-docx 的就是"能放进栏里"的尺寸。 */
        const span0 = columnSpan(region);
        const pushZoneImg = function (z) {
          const b = imageBlockOf(z);
          if (b && !region.spanning && !region.rawSpace && span0.width > 40 && b.w > span0.width - 2) {
            const k = (span0.width - 2) / b.w;
            b.w = Math.round(b.w * k * 10) / 10;
            b.h = Math.round(b.h * k * 10) / 10;
          }
          if (b) regionBlocks.push(b);
        };
        const takeZonesBefore = function (y) {
          while (zq.length && zoneTopRegion(zq[0]) <= y + 3) pushZoneImg(zq.shift());
        };
        /* 假区域的行是原始坐标（y 轴向上），和 zone.y0down 不是一个方向，
         * 混着比大小必然插错位置 —— 这条路直接先出图（这种页本来就是兜底）。 */
        if (region.rawSpace) {
          while (zq.length) pushZoneImg(zq.shift());
        }
        const segs = segmentTableAndText(zoneLines);
        for (const seg of segs) {
          const segLines = seg.lines || [];
          let segTop = Infinity;
          for (const l of segLines) {
            const y = (l.y0 != null) ? l.y0 : l.y;
            if (typeof y === 'number' && y < segTop) segTop = y;
          }
          if (isFinite(segTop)) takeZonesBefore(segTop);
          if (seg.kind === 'table') {
            /* 表题（"TABLE 2 …"/"Figure 3 …"）被 detectTable 内部剔掉了，
             * 但它本身是正文的一部分：单独还原成一段放在表格前面，
             * 否则 Word 里表格上方会少一行表题。 */
            const caps = (seg.lines || []).filter(function (l) {
              const txt = (l.items || []).map(function (x) { return x.str; }).join('').trim();
              return /^(?:TABLE|Table|FIGURE|Figure|Fig\.?|\u8868)\s*\d/i.test(txt);
            });
            for (const cl of caps) {
              const cp = linesToParagraphs([cl]);
              for (const para of cp) {
                const cb = paragraphToIR(para, bodySize, region);
                if (cb) regionBlocks.push(cb);
              }
            }
            const block = tableToIR(seg.table, bodySize);
            if (block) regionBlocks.push(block);
            continue;
          }
          const paras = linesToParagraphs(splitLinesByGaps(seg.lines));
          for (const para of paras) {
            /* 图可能夹在同一文本段的中间（一页里 Fig.3 在上、Fig.4 在中、正文在下）。
             * 只在段首插会让中间那张图掉到整页末尾，所以逐段比 y。 */
            let pTop = Infinity;
            for (const ln of (para.lines || [])) if (typeof ln.y0 === 'number' && ln.y0 < pTop) pTop = ln.y0;
            if (isFinite(pTop)) takeZonesBefore(pTop);
            const b = paragraphToIR(para, bodySize, region);
            if (typeof process !== 'undefined' && process.env.RDBG && b) {
              let px0 = Infinity, px1 = -Infinity;
              for (const ln of (para.lines || [])) { if (typeof ln.x0 === 'number') px0 = Math.min(px0, ln.x0); if (typeof ln.x1 === 'number') px1 = Math.max(px1, ln.x1); }
              console.warn('PDBG p' + pg.number + ' x[' + Math.round(px0) + ',' + Math.round(px1) + '] w=' + Math.round(px1 - px0) +
                ' "' + ((b.runs || []).map(function (r) { return r.t || ''; }).join('')).replace(/\s+/g, ' ').slice(0, 24) + '"');
            }
            if (b) regionBlocks.push(b);
          }
        }
        while (zq.length) pushZoneImg(zq.shift());
        if (!regionBlocks.length) return;
        /* 判"通栏"要用稳健边界：个别跨整版的行（页眉跑页、底部脚注）不应把
         * 窄侧栏/宽正文栏误判成通栏而拍平。spanning 由 layout 明确标记，
         * 所以这里不再用 min/max 包围盒兜底。 */
        const span = columnSpan(region);
        if (typeof process !== 'undefined' && process.env.RDBG) {
          const t0 = (regionBlocks[0] && ((regionBlocks[0].runs || []).map(function (r) { return r.t || ''; }).join('') || '')) || '';
          console.warn('RDBG p' + pg.number + ' span=' + Math.round(span.width) + '/' + Math.round(pg.width) +
            ' x0=' + Math.round(span.x0) + ' sp=' + (region.spanning ? 1 : 0) + ' n=' + regionBlocks.length +
            ' "' + t0.replace(/\s+/g, ' ').slice(0, 28) + '"');
        }
        /* 图比一栏宽（森林图、PRISMA 流程图）时也不能塞进栏里：整幅图会溢出 */
        const widePic = myZones.some(function (z) { return (z.x1 - z.x0) > pg.width * 0.6; });
        /* 大字号标题（刊名下方的通栏大标题）永远自己成段，不进栏容器：
         * 进了容器就会按 x 被分到左右栏，出现"IVF 与 ICSI / 临床试验"这种断标题。 */
        const bigTitle = regionBlocks.length > 0 && regionBlocks.every(function (b) {
          return b && (b.type === 'heading' || b.type === 'paragraph') && (b.size || 0) > bodySize * 1.5;
        });
        if (bigTitle) {
          flushBand();
          blocks.push(...regionBlocks);
          return;
        }
        const isWide = region.spanning || span.width > pg.width * 0.82 || widePic;
        if (isWide) {
          flushBand();
          blocks.push(...regionBlocks);                 // 通栏内容直接平铺
          return;
        }
        if (!pendingBand) pendingBand = { groups: [], x0: span.x0, x1: span.x1, y0: regionBandY(region)[0], y1: regionBandY(region)[1] };
        else {
          /* 只做"上下堆叠就另起一带"的判定；横向重叠交给页面级兜底（见上方 fake 判定），
           * 这里再判一次会把真实双栏（栏与栏有轻微交叠）误拆，导致表格丢失。 */
          const ry = regionBandY(region);
          if (ry[1] < pendingBand.y0 - Math.max(6, bodySize * 0.8) || ry[0] > pendingBand.y1 + Math.max(6, bodySize * 0.8)) {
            flushBand();
            pendingBand = { groups: [], x0: span.x0, x1: span.x1, y0: ry[0], y1: ry[1] };
          }
          pendingBand.x0 = Math.min(pendingBand.x0, span.x0);
          pendingBand.x1 = Math.max(pendingBand.x1, span.x1);
          pendingBand.y0 = Math.min(pendingBand.y0, ry[0]);
          pendingBand.y1 = Math.max(pendingBand.y1, ry[1]);
        }
        pendingBand.groups.push({ width: Math.round(span.width * 10) / 10, blocks: regionBlocks });
      });
      flushBand();
      /* 没被认领的图区不要再硬塞进结果：认领失败多半是"图区的框压到了正文"，
       * 这时正文没有被剔除，再补一张图就是图和字重复。宁可漏图也不能重字。 */
      if (opts.debugFigures) {
        for (const z of pgZones) {
          if (!z.used) console.warn('FIGSKIP p' + pg.number + ' ' + Math.round(z.x1 - z.x0) + 'x' +
            Math.round(z.y1down - z.y0down) + 'pt');
        }
      }
      /* 页与页之间保留分页（保证打印/导出后分页位置与原 PDF 一致）。
       * 例外：这一页含插图的，不补分页。图比文字占地方，按原来"满页"判据补分页，
       * 下一页开头会被顶到新页，只剩两三行孤字（实测 2 行的孤页）。让文字自然
       * 接着往下排，读起来才顺。 */
      const shownZones = (pgZones || []).filter(function (z) { return !!z.dataUrl; });
      if (opts.keepPageBreaks && pageIdx < pages.length - 1 && blocks.length &&
          !shownZones.length && pageFilled(pg.items, pg.height)) {
        blocks.push({ id: core.uid('b'), type: 'pagebreak' });
      }
    });

    /* 页边距：上下按页高夹取（见 estimateMargins），左右再压一次上限。
     * 不再用"分栏容器总宽反推左边距"——容器的两栏宽度不含栏间距，
     * 反推出来的左边距会偏小（实测某双栏样本被压到 18pt），
     * 而单纯夹个上限既能修掉 MDPI 那种 119pt 的离谱左边距，又不会动正常样本。 */
    const margin = estimateMargins(pages);
    if (pages[0]) {
      const W = pages[0].width;
      /* 只留一个"别把文字挤出纸面"的粗上限（34%）：0.14 时代会把原文 165pt 的
       * 左侧留白硬压到 83pt，导致"第 3 页起变通页"——那正是用户看到的问题。 */
      margin[0] = Math.max(18, Math.min(margin[0], Math.round(W * 0.34 * 10) / 10));
      margin[2] = Math.max(12, Math.min(margin[2], Math.round(W * 0.34 * 10) / 10));
    }

    const ir = core.newIR({
      source: 'pdf',
      fileName: opts.fileName || '',
      page: {
        width: pages[0] ? Math.round(pages[0].width * 100) / 100 : 595.28,
        height: pages[0] ? Math.round(pages[0].height * 100) / 100 : 841.89,
        margin: margin
      },
      assets: assets
    });
    ir.blocks = blocks;
    /* 合并"被硬拆开的续段"（方案 B 的核心）。
     * PDF 的文字是按行排的，一行结束不代表一段结束；旧逻辑虽然会往下接行，
     * 但遇到"缩进变化/栏边界/字号抖动"就会另起一段，于是英文单词被切成两半：
     *   …disturb ｜ ance/insomnia, shift work…
     * 后半段因为以低字母开头、翻译时被整段当成"零碎词"保留原文，读者看到的就是
     * 「睡眠障碍 ance/inso、轮班工作」。这里在 IR 层做最后一次拼接：上一段不是
     * 句末、下一段以英文小写字母（或 xxxx/ 这种碎片）开头 → 合成一段再翻译。 */
    ir.blocks = mergeContinuationParagraphs(ir.blocks);
    /* 不要把这些段落收进侧栏容器：容器一变长就会跨页继续排双栏，
     * 第 2 页于是出现"左边一窄栏单位信息 + 右边正文"的怪相（用户实测更糟）。
     * 首页的左右并排改由 render-docx 用无边框表格实现，不会跨页。 */
    /* 合并之后再把"跨行劈开的单词"粘回去（distur-bance/insomnia → disturbance/insomnia），
     * 这样译文不会再出现 "睡眠障碍 ance/inso" 这种半截英文。 */
    const vocab = buildVocab(pages.map(pg => ({ items: pg.rawItems || pg.items || [] })));
    /* 注意要递归进容器：侧栏容器把正文段收进了 columns[].blocks，
     * 只遍历顶层会漏掉整页正文（实测首页残留 "iety/depr" 就是这个原因）。 */
    const walk = (list) => (list || []).forEach(b => {
      if (!b) return;
      if (b.type === 'container' && b.columns) b.columns.forEach(g => walk(g.blocks));
      else repairBrokenWordsInBlock(b, vocab);
    });
    walk(ir.blocks);
    ir.pages = pageMeta;                 // 版式诊断用：每页的行与分栏
    while (ir.blocks.length && ir.blocks[ir.blocks.length - 1].type === 'pagebreak') ir.blocks.pop();
    ir.bodySize = bodySize;
    /* 页眉/页脚（期刊跑页、DOI、版权行）单独存起来，交给 render-docx 生成
     * 真正的 Word 页眉页脚；正文里已经把它们剔掉了，不会重复。 */
    ir.meta = ir.meta || {};
    ir.meta.headerFooter = headerFooter;
    ir.fontSizes = [...new Set(pages.flatMap(p => p.items.map(i => Math.round(i.size * 2) / 2)))].sort((a, b) => b - a);
    // 标题层级判定（与 Word 路径共用同一套规则）
    core.applyHeadingLevels(ir, {});
    /* Nature 的作者块被 PDF 拆成"几行姓名 + 一堆上标数字各自成段"，
     * 直接输出会变成 5 段姓名和 7 段"8,9""3,5"。这里把上标段与作者行
     * 粘回同一段（只粘紧邻的、明显是作者的段，不碰正文）。 */
    ir.blocks = mergeAuthorLines(ir.blocks);
    delete ir.messages;
    return ir;
  }

  function regionIndex(regions, region) {
    const i = regions.indexOf(region);
    return i < 0 ? 0 : i;
  }

  /** "8,9" / "1,5" 这种只由数字和逗号组成的段（作者上标） */
  function isSuperscriptRun(t) {
    const s = String(t || '').trim();
    return s.length > 0 && s.length <= 10 && /^[\d,，\s\u2013-]+$/.test(s);
  }

  /** 像"作者行"的段落：无中文、短、至少两个首字母大写的名字、带逗号或 & */
  function looksLikeAuthorLine(t) {
    const s = String(t || '').trim();
    if (!s || s.length > 140) return false;
    if (/[\u4e00-\u9fa5]/.test(s)) return false;
    if (/[.;:]["')]?$/.test(s)) return false;      // 句末标点 → 正文
    const names = s.match(/\b[A-Z\u00c0-\u00de][a-z\u00e5\u00e6\u00f8\u00e9\u00fc\u00f6\u00e4'\u2010-]+/g) || [];
    if (names.length < 2) return false;
    return /[,&\u00b7]/.test(s);
  }

  function mergeAuthorLines(blocks) {
    const out = [];
    for (const b of blocks || []) {
      if (b && b.type === 'pagebreak') { out.push(b); continue; }
      if (!b || b.type !== 'paragraph') { out.push(b); continue; }
      const t = (b.runs || []).map(r => r.t || '').join('');
      /* 往上最多找 8 个块，定位"这段所属的作者块"。Nature 的作者上标
       * 在阅读顺序里可能排在 "Check for updates" 之后，紧邻判断接不住。 */
      let host = null;
      for (let k = out.length - 1; k >= 0 && out.length - k <= 9; k--) {
        if (out[k].type !== 'paragraph') break;
        const tx = (out[k].runs || []).map(r => r.t || '').join('');
        if (looksLikeAuthorLine(tx)) { host = out[k]; break; }
      }
      const hostText = host ? (host.runs || []).map(r => r.t || '').join('') : '';
      const isSup = isSuperscriptRun(t);
      const glue = host && (isSup || (looksLikeAuthorLine(t) && /[,&\u00b7]$/.test(hostText.trim())));
      if (glue) {
        const runs = (b.runs || []).slice();
        if (runs.length && hostText && !/\s$/.test(hostText) && !/^\s/.test(runs[0].t || '')) {
          runs.unshift(Object.assign({}, runs[0], { t: ' ' }));   // 补空格，别粘成 "Gabrielsen,Kilian"
        }
        host.runs = (host.runs || []).concat(runs);
        continue;
      }
      out.push(b);
    }
    return out;
  }

  function estimateMargins(pages) {
    const DBG_MARGIN = (typeof process !== 'undefined' && process.env && process.env.DBG_MARGIN);
    const lefts = [], rights = [], tops = [], bottoms = [], gaps = [];
    /* 逐页的版心左/右边界。为什么要"逐页 + 取中位数"：
     * 这本期刊正文页是"左侧很宽的单栏"（左 152pt / 右 88pt），而首页是
     * "左窄栏 + 右宽栏"（左 52pt）。若把所有页混在一起取最小值，会被首页
     * 的窄栏和页脚的小字拽到 35pt，Word 里正文就顶到纸边 —— 用户看到的
     * "第 3 页起变成通页、不像原文左边宽"就是这个原因。 */
    const pageLefts = [], pageRights = [];
    for (const pg of pages) {
      const H = pg.height || 842;
      const yUp = pg.yUp !== false;
      let pl = Infinity, pr = Infinity;
      for (const it of pg.items) {
        /* 页眉页脚所在的两条页边带要排除，否则它们会把"右边距"算成 30pt */
        const dTop = yUp ? (H - it.y1) : it.y0;
        const dBot = yUp ? it.y0 : (H - it.y1);
        if (dTop < H * 0.05 || dBot < H * 0.04) continue;
        lefts.push(it.x0); rights.push(pg.width - it.x1);
        tops.push(dTop); bottoms.push(dBot);
        if (it.x0 < pl) pl = it.x0;
        if (pg.width - it.x1 < pr) pr = pg.width - it.x1;
      }
      if (isFinite(pl) && pl > 0) { pageLefts.push(pl); pageRights.push(pr); }
      // 版面上下的大块留白比"5% 分位"更能代表真实页边距
      const lines = layout.groupLines(pg.items);
      for (const ln of lines) {
        if (ln.x0 == null || ln.x1 == null) continue;
        const dTop = yUp ? (H - (ln.y1 != null ? ln.y1 : ln.y0)) : ln.y0;
        const dBot = yUp ? ln.y0 : (H - (ln.y1 != null ? ln.y1 : ln.y0));
        if (dTop < H * 0.05 || dBot < H * 0.04) continue;   // 页眉/页脚带不算版心
        lefts.push(ln.x0);
        rights.push(pg.width - ln.x1);
      }
      const sizes = lines.map(l => l.size || 10).sort((a, b) => a - b);
      const medSize = sizes[Math.floor(sizes.length / 2)] || 10;
      for (let i = 1; i < lines.length; i++) {
        const g = lines[i].y0 - lines[i - 1].y1;
        if (g > medSize * 2.2) gaps.push({ gap: g, after: lines[i - 1].y1, before: lines[i].y0 });
      }
    }
    const median = arr => {
      if (!arr.length) return null;
      const a = arr.slice().sort((x, y) => x - y);
      const m = Math.floor(a.length / 2);
      return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
    };
    const q = (arr, p) => {
      if (!arr.length) return 56.7;
      const a = arr.slice().sort((x, y) => x - y);
      return a[Math.min(a.length - 1, Math.max(0, Math.floor(a.length * p)))];
    };
    // 取最大的纵向留白作为页边距（页面最上方/最下方）
    let top = q(tops, 0.05), bottom = q(bottoms, 0.05);
    if (gaps.length) {
      gaps.sort((a, b) => b.gap - a.gap);
      const g = gaps[0];
      top = Math.min(top, g.after);
      // 底部留白
      const bottomsFromGap = pages.map(pg => pg.height - g.before);
      bottom = Math.min(bottom, Math.min(...bottomsFromGap));
    }
    /* 上/下边距上限压到 9% 页高：MDPI 这类版式顶部有 logo 带 + "N of M" 页眉，
     * 会把"最大留白"估成 120pt 以上，Word 里正文被顶到页面中间，看起来"格式全变了"。 */
    const H = (pages[0] && pages[0].height) || 842;
    const W = (pages[0] && pages[0].width) || 595;
    const clamp = (v, max) => Math.max(18, Math.min(max, Math.round(v * 10) / 10));
    /* 左右边距：用"行首 x 的众数"（按 5pt 分箱）—— 正文所有行几乎都从同一
     * 个 x 开始，众数就是版心左边界。取最小值会被页脚小字/首页窄栏拽到纸边
     * （实测 35pt，第 3 页起变成通页）；取中位数被首页与正文页各占一半拉中间
     * （83pt）。众数对这两种干扰都免疫：本书正文页众数=152pt，与 PDF 一致。 */
    const modeOf = arr => {
      if (!arr.length) return null;
      const bins = new Map();
      for (const v of arr) { const k = Math.round(v / 5); bins.set(k, (bins.get(k) || 0) + 1); }
      let bestK = null, bestN = 0;
      for (const [k, n] of bins) if (n > bestN) { bestN = n; bestK = k; }
      return bestN >= Math.max(3, arr.length * 0.2) ? bestK * 5 : null;
    };
    const lineLefts = pageLefts.concat(lefts);
    const lineRights = pageRights.concat(rights);
    /* 左右边距：以「行首 x 的众数」为准 —— 正文所有行几乎都从同一个 x 开始，
     * 众数就是版心左边界（本样本 165pt，与原文 166pt 一致）。
     *
     * 唯一的例外：当众数已经超过页宽的 28%，说明"行数最多的那一列"并不是版心
     * 左边界，而是双栏里的右栏 / 带左侧元信息栏的版式（MDPI、Frontiers 首页）。
     * 这时改用 10% 分位数（窄栏那一侧）。
     *
     * 曾经写成 min(众数, 10%分位)，在 30 页的长文档上会翻车：单位信息、参考文献、
     * 表格单元格等零星短行把分位数拉到 51pt，于是正文被顶到纸边（用户看到的"通页"）。
     */
    const modeL = modeOf(lineLefts), qL = q(lineLefts, 0.10);
    const modeR = modeOf(lineRights), qR = q(lineRights, 0.10);
    const pick = (mode, qq, fallbackList) => {
      if (mode != null && mode <= W * 0.28) return mode;
      if (qq != null) return qq;
      if (mode != null) return mode;
      return Math.min.apply(null, fallbackList.length ? fallbackList : [56.7]);
    };
    const L = pick(modeL, qL, lefts);
    const R = pick(modeR, qR, rights);
    const T = (top != null && isFinite(top)) ? top : Math.min.apply(null, tops.length ? tops : [56.7]);
    const B = (bottom != null && isFinite(bottom)) ? bottom : Math.min.apply(null, bottoms.length ? bottoms : [56.7]);
    if (typeof process !== 'undefined' && process.env && process.env.DBG_MARGIN) {
      const bins = new Map();
      for (const v of lineLefts) { const k = Math.round(v / 5); bins.set(k, (bins.get(k) || 0) + 1); }
      const top5 = Array.from(bins.entries()).sort((a, b) => b[1] - a[1]).slice(0, 5);
      console.log('[margins] pages=' + pages.length + ' pageLefts=' + JSON.stringify(pageLefts.map(v => Math.round(v))) +
        ' pageRights=' + JSON.stringify(pageRights.map(v => Math.round(v))) +
        ' 左x众数候选=' + JSON.stringify(top5) + ' L=' + Math.round(L) + ' R=' + Math.round(R));
    }
    return [
      clamp(L, W * 0.34),
      clamp(T, H * 0.10),
      clamp(R, W * 0.30),
      clamp(B, H * 0.10)
    ];
  }

  /**
   * 表格区域 → IR 表格块
   */
  /* ---------------- 表格线（横线）通道 ----------------
   * 为什么需要：MDPI / Elsevier 的三线表只有横线，没有竖线；单元格里是整句
   * 长文本，既没有稳定空档、也没有短词特征，靠 detectTable 的启发式必然失败
   * （实测某 30 页综述的 Table 1 被拆成 100 多段英文碎片，看着像"只翻译了一半"）。
   * 做法：把页面上的横线取出来 → 相邻横线之间就是一个"行带" → 行带内按 x 空档
   * 切单元格 → 用各行的单元格中心聚类出列 → 拼成 grid 交给 tableToIR。 */

  /** 取一页的横线，坐标换成与 items 一致（yUp 时用 PDF 用户空间，否则翻成 y 向下）*/
  async function pageRulesH(page, viewport, yUp, pdfjs) {
    if (!page || typeof page.getOperatorList !== 'function') return null;
    const O = pdfjs.OPS;
    const ops = await page.getOperatorList();
    const mul = (m, n) => [
      m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
      m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
      m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]
    ];
    const ap = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
    const nmOf = fn => {
      for (const k in O) if (O[k] === fn) return k;
      return '';
    };
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    const out = [];
    for (let i = 0; i < ops.fnArray.length; i++) {
      const nm = nmOf(ops.fnArray[i]);
      const a = ops.argsArray[i];
      if (nm === 'save') stack.push(ctm.slice());
      else if (nm === 'restore') ctm = stack.pop() || ctm;
      else if (nm === 'transform') { ctm = mul(ctm, a); }
      else if (nm === 'constructPath') {
        const g = a[0], ar = a[1] || [];
        let k = 0, cur = null;
        for (const sub of g) {
          if (sub === O.moveTo) { cur = ap(ctm, ar[k], ar[k + 1]); k += 2; }
          else if (sub === O.lineTo) {
            const p2 = ap(ctm, ar[k], ar[k + 1]); k += 2;
            if (cur && Math.abs(p2[1] - cur[1]) < 0.6 && Math.abs(p2[0] - cur[0]) > 2) {
              out.push({
                y: yUp ? p2[1] : (viewport.height - p2[1]),
                x0: Math.min(p2[0], cur[0]),
                x1: Math.max(p2[0], cur[0])
              });
            }
            cur = p2;
          } else if (sub === O.rectangle) { k += 4; }
        }
      }
    }
    /* 表格横线常常是"一格一段"画出来的（Nature Table 1：x40-162 / 162-228 /
     * 228-294 三段拼成一行）。不先并回整行，tablesFromRules 会按 (x0,x1) 把
     * 每段归成一组、各组都凑不满 4 条横线，整张表就丢了。 */
    out.sort((a, b) => (a.y - b.y) || (a.x0 - b.x0));
    const merged = [];
    for (const s of out) {
      const last = merged[merged.length - 1];
      if (last && Math.abs(last.y - s.y) <= 0.8 && s.x0 - last.x1 <= 5) {
        last.x1 = Math.max(last.x1, s.x1);
        continue;
      }
      merged.push({ y: s.y, x0: s.x0, x1: s.x1 });
    }
    return merged;
  }

  /** 单元格文字：行内按 x 拼、行间按阅读方向拼（yUp 时 y 大的在上）*/
  function cellTextOf(items, yUp) {
    const lines = [];
    const sorted = items.slice().sort((a, b) => yUp ? (b.y0 - a.y0) : (a.y0 - b.y0));
    for (const it of sorted) {
      let ln = null;
      for (const l of lines) if (Math.abs(l.y - it.y0) < 4) { ln = l; break; }
      if (!ln) { ln = { y: it.y0, parts: [] }; lines.push(ln); }
      ln.parts.push(it);
    }
    lines.sort((a, b) => yUp ? (b.y - a.y) : (a.y - b.y));
    return lines.map(l => l.parts.sort((a, b) => a.x0 - b.x0).map(p => p.str).join(''))
      .join(' ').replace(/\s+/g, ' ').trim();
  }

  /** 从横线还原表格；没有横线或结构不成立就返回 null */
  function tablesFromRules(pg) {
    if (!pg || !pg.rulesH || pg.rulesH.length < 4) return null;
    const yUp = pg.yUp !== false;
    /* 同一扣、同跨度的横线归为一组（一页可能有多张表）*/
    const groups = [];
    for (const h of pg.rulesH) {
      let g = null;
      for (const x of groups) {
        if (Math.abs(x.x0 - h.x0) < 3 && Math.abs(x.x1 - h.x1) < 3) { g = x; break; }
      }
      if (!g) { g = { x0: h.x0, x1: h.x1, ys: [] }; groups.push(g); }
      if (!g.ys.some(y => Math.abs(y - h.y) < 2)) g.ys.push(h.y);
    }
    const tables = [];
    for (const g of groups) {
      /* 并排两栏表（Nature 的 Table 1 + Table 1 continued 各占半页）宽度只有
       * 页宽的 0.42，按 0.45 卡会把两张真表都丢掉，退化成两栏正文。
       * 0.25 仍然挡得住页眉分隔线（那种"表"只有 1~2 条横线）。 */
      if (g.x1 - g.x0 < pg.width * 0.25) continue;
      /* 至少要 4 条横线（=3 个行带起步），三线表才有意义；
       * 只要求 5 条会把小的 3 行表直接丢掉。 */
      if (g.ys.length < 4) continue;
      g.ys.sort((a, b) => a - b);
      /* y-up 空间里 y 越大越靠上，排序后是"从下往上"；表格行必须自上而下，
       * 否则表头会跑到表格中间（实测 MDPI 表头被塞到第 3 行）。 */
      if (yUp) g.ys.reverse();
      const bandsAll = [];
      for (let i = 0; i < g.ys.length - 1; i++) {
        const lo = Math.min(g.ys[i], g.ys[i + 1]);
        const hi = Math.max(g.ys[i], g.ys[i + 1]);
        const inside = pg.items.filter(it =>
          it.y0 >= lo - 1 && it.y0 <= hi + 1 && it.x0 >= g.x0 - 4 && it.x0 <= g.x1 + 4);
        if (!inside.length) continue;
        /* 行带内按 x 空档切单元格（空档阈值 6pt：比字间距大，比栏间距小）*/
        const byX = inside.slice().sort((a, b) => a.x0 - b.x0);
        const cells = [];
        let cur = null;
        for (const it of byX) {
          if (!cur) { cur = { x0: it.x0, x1: it.x1, items: [it] }; continue; }
          if (it.x0 - cur.x1 > 6) { cells.push(cur); cur = { x0: it.x0, x1: it.x1, items: [it] }; }
          else { cur.x1 = Math.max(cur.x1, it.x1); cur.items.push(it); }
        }
        if (cur) cells.push(cur);
        /* 行带校验：真正的表格行至少 3 个单元格（多列表格必有），
         * 而"两条线之间夹着正文"的那种带只有 1 个（整段正文被拼成一格）。
         * 阈值不能只看高度：MDPI 表格一行有 6~8 行文字，行高能到 150pt，
         * 只按高度过滤会把真表格行一起丢掉（实测退化成 1 张 2 行表）。 */
        if (cells.length < 3) continue;
        if (hi - lo > 320) continue;
        bandsAll.push({ lo, hi, cells, y: hi });
      }
      /* 按 y 相邻切成多张表（中间被正文隔开的就是两张表）。
       * 阈值要大于"最高的表格行"：MDPI 表格一行能有 150pt 高，
       * 取 7 倍正文高度会把一张表切成 4 张（实测）。 */
      const maxRunGap = Math.max(200, (pg.bodySize || 10) * 24);
      /* 并排两张表共用一个横线组时，两表的行带 y 交错在一起，先按"栏间空档"
       * 把行带切成左右两份，再各自成表 —— 否则左表参数名会和右表数值拼成一行。 */
      const findGutterAll = (bands) => {
        const cand = [];
        for (const b of bands) {
          const cs = b.cells.slice().sort((a, c) => a.x0 - c.x0);
          for (let i = 1; i < cs.length; i++) {
            if (cs[i].x0 - cs[i - 1].x1 >= 12) cand.push((cs[i - 1].x1 + cs[i].x0) / 2);
          }
        }
        for (const gx of cand) {
          if (bands.some(b => b.cells.some(c => c.x0 < gx && c.x1 > gx))) continue;
          /* 真·并排两表：既有"只在左"的行带，也有"只在右"的行带（两表行距
           * 各走各的）；普通宽表每条行带都横跨两侧，不会被切。 */
          let leftOnly = 0, rightOnly = 0;
          for (const b of bands) {
            const L = b.cells.filter(c => (c.x0 + c.x1) / 2 < gx).length;
            const R = b.cells.filter(c => (c.x0 + c.x1) / 2 >= gx).length;
            if (!R && L >= 2) leftOnly++;
            else if (!L && R >= 2) rightOnly++;
          }
          if (leftOnly >= 2 && rightOnly >= 2) return gx;
        }
        return null;
      };
      const runs = [];
      const pushRuns = (bands) => {
        const rs = [];
        for (const b of bands) {
          const last = rs[rs.length - 1];
          if (last && Math.abs(last[last.length - 1].y - b.y) < maxRunGap) last.push(b);
          else rs.push([b]);
        }
        for (const r of rs) runs.push(r);
      };
      const gxAll = findGutterAll(bandsAll);
      if (gxAll) {
        const side = (isLeft) => bandsAll.map(b => {
          const cells = b.cells.filter(c => isLeft
            ? (c.x0 + c.x1) / 2 < gxAll : (c.x0 + c.x1) / 2 >= gxAll);
          return cells.length ? { lo: b.lo, hi: b.hi, cells: cells, y: b.y } : null;
        }).filter(Boolean);
        pushRuns(side(true));
        pushRuns(side(false));
      } else {
        pushRuns(bandsAll);
      }
      /* 由一批行带造一张表（列锚点取单元格最多的那条带，通常是表头）*/
      const mkTable = (bands) => {
        if (!bands || !bands.length) return null;
        let anchorBand = bands[0];
        for (const b of bands) if (b.cells.length > anchorBand.cells.length) anchorBand = b;
        if (anchorBand.cells.length < 3) return null;
        const anchors = anchorBand.cells.map(c => (c.x0 + c.x1) / 2).sort((a, b) => a - b);
        const colCount = anchors.length;
        const grid = bands.map(b => {
          const row = new Array(colCount).fill(null);
          for (const c of b.cells) {
            const mid = (c.x0 + c.x1) / 2;
            let best = 0, bd = Infinity;
            for (let i = 0; i < colCount; i++) {
              const d = Math.abs(anchors[i] - mid);
              if (d < bd) { bd = d; best = i; }
            }
            if (row[best]) row[best] = { items: row[best].items.concat(c.items) };
            else row[best] = { items: c.items.slice() };
          }
          return row.map(cell => {
            if (!cell) return null;
            const text = cellTextOf(cell.items, yUp);
            const size = cell.items.length ? Math.round(cell.items[0].size * 10) / 10 : null;
            return {
              items: [{
                str: text, size: size, font: cell.items[0].font || '',
                x0: Math.min.apply(null, cell.items.map(i => i.x0)),
                x1: Math.max.apply(null, cell.items.map(i => i.x1)),
                y0: cell.items[0].y0
              }]
            };
          });
        });
        /* 列分界 = 相邻锚点中点 */
        const walls = [];
        for (let i = 1; i < colCount; i++) walls.push((anchors[i - 1] + anchors[i]) / 2);
        return {
          top: Math.min.apply(null, bands.map(b => b.lo)),
          bot: Math.max.apply(null, bands.map(b => b.hi)),
          grid: grid, colCount: colCount, walls: walls, quality: 1, fromRules: true,
          x0: g.x0, x1: g.x1
        };
      };
      /* 并排两张表（Nature 的 Table 1 ｜ Table 1 continued）：共用同样的横线，
       * 会被当成一张 6 列表，左右两表被压成同一行。若某个 x 位置在所有行带里
       * 都没有任何单元格跨过（真正的栏间空档），就在那里切开成两张表。 */
      const findGutter = (bands) => {
        const cand = [];
        for (const b of bands) {
          const cs = b.cells.slice().sort((a, c) => a.x0 - c.x0);
          for (let i = 1; i < cs.length; i++) {
            const gap = cs[i].x0 - cs[i - 1].x1;
            if (gap >= 12) cand.push((cs[i - 1].x1 + cs[i].x0) / 2);
          }
        }
        for (const gx of cand) {
          const blocked = bands.some(b => b.cells.some(c => c.x0 < gx && c.x1 > gx));
          if (blocked) continue;
          const leftCols = bands[0].cells.filter(c => (c.x0 + c.x1) / 2 < gx).length;
          const rightCols = bands[0].cells.filter(c => (c.x0 + c.x1) / 2 >= gx).length;
          if (leftCols >= 2 && rightCols >= 2) return gx;
        }
        return null;
      };
      for (const bands of runs) {
        /* 单行带也可以是合法表格（只有一条数据行的表），不能因为"只有 1 行"丢掉 */
        if (!bands.length) continue;
        const one = mkTable(bands);
        if (one) tables.push(one);
      }
    }
    if (!tables.length) return null;
    /* 按视觉顺序（页面自上而下）返回 */
    /* 视觉顺序：y-up 页面里 y 越大越靠上，所以"表格上沿"是 bot 而不是 top
     * （用 top 排会把并排的右表排到左表前面，实测 Nature Table 1 就是反的）。
     * 上沿相同（并排两表）时按 x 从左到右。 */
    const visTop = (t) => (yUp ? -t.bot : t.top);
    tables.sort((a, b) => {
      const d = visTop(a) - visTop(b);
      if (Math.abs(d) > 2) return d;
      return (a.x0 || 0) - (b.x0 || 0);
    });
    return tables;
  }

  /** 把区域里的文字变成块（不合并分栏容器，供"表格页"使用）*/
  function flatBlocksOf(regions, bodySize) {
    const out = [];
    for (const region of regions || []) {
      const lines = region.lines || [];
      if (!lines.length) continue;
      const segs = segmentTableAndText(lines);
      const lineY = (ln) => {
        if (!ln) return null;
        if (typeof ln.y0 === 'number') return ln.y0;
        if (typeof ln.y === 'number') return ln.y;
        return null;
      };
      for (const seg of segs) {
        if (seg.kind === 'table') {
          const block = tableToIR(seg.table, bodySize);
          if (block) { block._y = lineY(seg.lines[0]); out.push(block); continue; }
          /* 分段器偶尔会切出一个"没有网格"的空表格段（Nature 首页作者行就是
           * 这样被吞掉的：整行落进 table 段，grid 为空，tableToIR 返回 null，
           * 文字既不在表里也不在正文里）。这种情况把它的行退回段落，一个字都不丢。 */
          if (seg.lines && seg.lines.length) {
            const p2 = linesToParagraphs(splitLinesByGaps(seg.lines));
            for (const para of p2) {
              const b2 = paragraphToIR(para, bodySize, region);
              if (b2) { b2._y = lineY((para.lines && para.lines[0]) || seg.lines[0]); out.push(b2); }
            }
          }
          continue;
        }
        const paras = linesToParagraphs(splitLinesByGaps(seg.lines));
        for (const para of paras) {
          const b = paragraphToIR(para, bodySize, region);
          if (b) { b._y = lineY((para.lines && para.lines[0]) || seg.lines[0]); out.push(b); }
        }
      }
    }
    return out;
  }

  function tableToIR(t, bodySize) {
    if (!t || !t.grid || !t.grid.length) return null;
    /* 整张表一个字都没有 = 伪表格（首页 Received/Accepted 日期框被识别成
     * 11 个空格子）。这种表在 Word 里只是一排空框，直接丢掉。 */
    let anyText = false;
    for (const row of t.grid) {
      for (const cell of (row || [])) {
        if (cell && cell.items && cell.items.some(it => (it.str || '').trim())) { anyText = true; break; }
      }
      if (anyText) break;
    }
    if (!anyText) return null;
    /* 只有一列的"表格"不是表（首页 Received/Accepted/Published 那个日期框
     * 被 recognize 成 1×11 的表，Word 里是一堆空格子）。退回段落，
     * 文字一个都不丢。 */
    const colCount = t.grid.reduce((m, r) => Math.max(m, (r || []).length), 0);
    if (colCount < 2) {
      const items = [];
      for (const row of t.grid) for (const cell of (row || [])) if (cell && cell.items) items.push.apply(items, cell.items);
      if (!items.length) return null;
      const text = core.smartJoin(items.map(i => i.str));
      return paragraphToIR({ lines: [{ items: items }], text: text }, bodySize, null);
    }
    const rows = t.grid.map(row => row.map(cell => {
      if (!cell) return { text: '', runs: [], colspan: 1, rowspan: 1 };
      const items = cell.items.slice().sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0));
      const text = core.smartJoin(items.map(i => i.str)).trim();
      const size = items.length ? Math.round(items[0].size * 10) / 10 : null;
      const bold = items.length ? items.filter(i => /bold|black|heavy|semibold/i.test(i.font)).length > items.length / 2 : false;
      const numeric = /^[\d.,%±<>≤≥~\-–—\s()]+$/.test(text);
      const runs = [{ t: text }];
      if (size) runs[0].size = size;
      if (bold) runs[0].b = true;
      return {
        text: text, runs: runs, colspan: 1, rowspan: 1,
        size: size,
        align: numeric ? 'center' : null
      };
    }));
    /* 列宽按 PDF 的**几何**算，交给 Word 用绝对列宽：
     * 若按"单元格文字长度"分配，译文一变长变短列宽就跟着变 ——
     * 实测同一张表在未翻译时排得好，翻译后 "MR method" 列被挤成
     * "Weighte/d median" 三行。t.walls 是 detectTable 求出的列分界。 */
    let colWidths = null;
    let gx0 = Infinity, gx1 = -Infinity;
    for (const row of t.grid) {
      for (const cell of row) {
        if (!cell || !cell.items) continue;
        for (const it of cell.items) {
          if (it.x0 < gx0) gx0 = it.x0;
          if (it.x1 > gx1) gx1 = it.x1;
        }
      }
    }
    const walls = (t.walls || []).filter(function (w) { return w > gx0 + 2 && w < gx1 - 2; }).sort(function (a, b) { return a - b; });
    if (gx1 > gx0 && walls.length + 1 === (rows[0] || []).length) {
      const edges = [gx0].concat(walls, [gx1]);
      colWidths = [];
      for (let k = 1; k < edges.length; k++) colWidths.push(Math.round((edges[k] - edges[k - 1]) * 10) / 10);
    }
    return {
      id: core.uid('t'), type: 'table', rows: rows,
      headerRows: 1,
      source: 'pdf', columnCount: t.colCount, colWidths: colWidths
    };
  }

  /**
   * 段落 → IR 段落块（保留字号、加粗、缩进、对齐）
   */
  function paragraphToIR(para, bodySize, region) {
    const allItems = para.lines.flatMap(l => l.items);
    if (!allItems.length) return null;
    const text = core.normSpace(para.text);
    if (!text.trim()) return null;

    const sizes = allItems.map(i => i.size).sort((a, b) => a - b);
    const size = Math.round(sizes[Math.floor(sizes.length / 2)] * 10) / 10;
    const boldCount = allItems.filter(i => /bold|black|heavy|semibold|demibold/i.test(i.font)).length;
    const bold = boldCount > allItems.length * 0.6;
    const mono = allItems.filter(i => /mono|courier|consol/i.test(i.font)).length > allItems.length * 0.6;

    // 对齐推断：比较左右边界与区域边界
    const rBox = region ? region.box : layout.unionBox(allItems);
    const leftGap = Math.min(...allItems.map(i => i.x0)) - rBox.x0;
    const rightGap = rBox.x1 - Math.max(...allItems.map(i => i.x1));
    const lineWidths = para.lines.map(l => Math.max(...l.items.map(i => i.x1)) - Math.min(...l.items.map(i => i.x0)));
    const avgW = lineWidths.reduce((a, b) => a + b, 0) / Math.max(1, lineWidths.length);
    const regionW = rBox.x1 - rBox.x0;
    let align = null;
    if (para.lines.length === 1 && avgW < regionW * 0.72) {
      if (Math.abs(leftGap - rightGap) < Math.max(8, regionW * 0.08)) align = 'center';
      else if (rightGap < leftGap * 0.4) align = 'right';
    } else if (para.lines.length > 1) {
      const rights = para.lines.map(l => Math.max(...l.items.map(i => i.x1)));
      const spread = Math.max(...rights) - Math.min(...rights);
      if (spread < size * 1.2 && avgW > regionW * 0.8) align = 'justify';
    }

    // 首行缩进
    let indent = null;
    if (para.lines.length > 1) {
      const first = para.lines[0], rest = para.lines.slice(1);
      const fLeft = Math.min(...first.items.map(i => i.x0));
      const rLeft = Math.min(...rest.flatMap(l => l.items.map(i => i.x0)));
      const d = fLeft - rLeft;
      if (d > size * 0.5 && d < size * 4) indent = Math.round(d * 10) / 10;
    } else {
      const d = Math.min(...allItems.map(i => i.x0)) - rBox.x0;
      if (d > size * 0.5 && d < size * 4) indent = Math.round(d * 10) / 10;
    }

    // 行距估算
    let lineHeight = null;
    if (para.lines.length > 1) {
      const baselines = para.lines.map(l => l.cy);
      const diffs = [];
      for (let i = 1; i < baselines.length; i++) diffs.push(baselines[i] - baselines[i - 1]);
      diffs.sort((a, b) => a - b);
      const med = diffs[Math.floor(diffs.length / 2)];
      if (med && size) lineHeight = Math.round((med / size) * 100) / 100;
    }

    const runs = [];
    // 保留文字内部的样式差异（粗体词、斜体词）
    for (const item of allItems) {
      const st = inferStyle(item.font, item.size, bodySize);
      const t = item.str;
      if (!t) continue;
      const last = runs[runs.length - 1];
      const sameStyle = last && !!last.b === !!st.b && !!last.i === !!st.i &&
        Math.abs((last.size || size) - (st.size || size)) < 0.3;
      if (sameStyle) last.t = core.smartJoin([last.t, t]);
      else runs.push(Object.assign({ t: t }, st, { size: st.size }));
    }
    // 合并后统一字号：与中位字号差异很小的直接用中位字号，减少噪声
    for (const r of runs) if (r.size && Math.abs(r.size - size) < 0.4) r.size = size;

    return {
      id: core.uid('b'),
      type: 'paragraph',
      runs: runs.length ? runs : [{ t: text, size: size }],
      size: size,
      bold: bold,
      mono: mono || undefined,
      align: align,
      indent: indent,
      lineHeight: lineHeight,
      source: 'pdf',
      __para: true
    };
  }

  return {
    extractPDF, makeItem, filterMargins, findRepeatedTexts, dropRepeatedText, collectHeaderFooter, linesToParagraphs, segmentTableAndText,
    tableToIR, paragraphToIR, inferStyle, fontsCompat, normalizePageCoords,
    estimateMargins, dedupeTextLayers,
    /* 仅测试用：直接验证"表格线"通道的分组/行带/列聚类逻辑 */
    __tablesFromRules: tablesFromRules,
    __cellTextOf: cellTextOf,
    __figDebug: function () { return lastFigDebug; },
    __figClaims: function () { return figClaims; }
  };
});
