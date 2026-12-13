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
      font: fontsCompat(fontName),
      hasEOL: !!textContentItem.hasEOL,
      dir: textContentItem.dir || 'ltr'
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
        const keep = items.filter(it => /[A-Za-z\u4e00-\u9fff]/.test(String(it.str || '')));
        const pick = keep.length ? keep : items;
        const text = pick.map(i => i.str).join('').replace(/\s+/g, ' ').trim();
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
        const text = g.items.slice().sort((a, b) => a.x0 - b.x0)
          .map(i => i.str).join('').replace(/\s+/g, ' ').trim();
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
    return {
      header: header.slice(0, maxEach),
      footer: footer.slice(0, maxEach),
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
    for (const b of list) {
      const prev = out.length ? out[out.length - 1] : null;
      if (prev && prev.type === 'paragraph' && b && b.type === 'paragraph' &&
          !prev._sealed && prev.runs && b.runs &&
          (prev.size || 0) === (b.size || 0)) {
        const pt = textOfBlock(prev), bt = textOfBlock(b);
        if (pt && bt && !endsSentence(pt) && looksContinuation(bt)) {
          /* 行内样式跟着原段走：续段只是同一句的后半截，样式差异可忽略 */
          prev.runs = [{ t: core.smartJoin([pt, bt]) }];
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
    while (i < lines.length) {
      let found = null;
      // 优先取"从 i 开始最长且成立"的表格
      for (let j = lines.length; j >= i + 2; j--) {
        const cand = lines.slice(i, j);
        const t = layout.detectTable(cand, { minCols: 2, minRows: 2 });
        if (t && t.quality >= 0.8 && t.colCount >= 2) { found = { t: t, lines: cand }; break; }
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
      pages.push({
        yUp: yUp,
        rulesH: rulesH,
        number: p, width: viewport.width, height: viewport.height,
        items: normalizePageCoords(deduped, viewport.width, viewport.height),
        /* 过滤前的原始项：filterMargins 会把页眉页脚当场丢掉，
         * 但我们要用它们还原 Word 的页眉页脚，所以留一份。 */
        rawItems: normalizePageCoords(items, viewport.width, viewport.height),
        medianSize: filtered.medianSize,
        droppedByMargin: filtered.dropped || 0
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

    const assets = [];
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
      if (!pg.items.length) {
        pageMeta.push({ number: pg.number, width: pg.width, height: pg.height, columns: [], lines: [], lineCount: 0 });
        return;
      }
      let regions = layout.analyzePage(pg.items, { yUp: pg.yUp !== false });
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
            lines: olines, items: pg.items, spanning: true, depth: 0,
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
          allLines.push({
            x: x0 == null ? null : Math.round(x0 * 10) / 10,
            x1: x1 == null ? null : Math.round(x1 * 10) / 10,
            y: Math.round(((ln.y0 != null ? ln.y0 : (ln.y || 0))) * 10) / 10,
            size: ln.size,
            text: String(ln.text || (ln.items ? ln.items.map(i => i.str).join('') : '')).slice(0, 400),
            region: { x0: Math.round(r.box.x0), x1: Math.round(r.box.x1), spanning: !!r.spanning }
          });
        });
      });
      pageMeta.push({
        number: pg.number,
        width: pg.width,
        height: pg.height,
        columns: (regions || []).map(r => ({
          x: Math.round(r.box.x0),
          x1: Math.round(r.box.x1),
          spanning: !!r.spanning,
          lineCount: (r.lines || []).length
        })),
        lines: allLines,
        lineCount: allLines.length,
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
      if (ruleTables && ruleTables.length) {
        const inTable = (it) => ruleTables.some(t => it.y0 >= t.top - 1 && it.y0 <= t.bot + 1);
        const outside = pg.items.filter(it => !inTable(it));
        const regs = outside.length ? layout.analyzePage(outside, { yUp: pg.yUp !== false }) : [];
        const parts = [];
        for (const r of regs) {
          const bs = flatBlocksOf([r], bodySize);
          if (!bs.length) continue;
          const cy = ((r.box && r.box.y0 != null ? r.box.y0 : 0) + (r.box && r.box.y1 != null ? r.box.y1 : 0)) / 2;
          parts.push({ key: pg.yUp !== false ? -cy : cy, blocks: bs });
        }
        for (const t of ruleTables) {
          const block = tableToIR(t, bodySize);
          if (!block) continue;
          const cy = (t.top + t.bot) / 2;
          parts.push({ key: pg.yUp !== false ? -cy : cy, blocks: [block] });
        }
        parts.sort((a, b) => a.key - b.key);
        for (const pt of parts) blocks.push.apply(blocks, pt.blocks);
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
      regions.forEach(function (region) {
        const regionBlocks = [];
        const segs = segmentTableAndText(region.lines);
        for (const seg of segs) {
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
            const b = paragraphToIR(para, bodySize, region);
            if (b) regionBlocks.push(b);
          }
        }
        if (!regionBlocks.length) return;
        /* 判"通栏"要用稳健边界：个别跨整版的行（页眉跑页、底部脚注）不应把
         * 窄侧栏/宽正文栏误判成通栏而拍平。spanning 由 layout 明确标记，
         * 所以这里不再用 min/max 包围盒兜底。 */
        const span = columnSpan(region);
        const isWide = region.spanning || span.width > pg.width * 0.82;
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
      // 页与页之间保留分页（保证打印/导出后分页位置与原 PDF 一致）
      if (opts.keepPageBreaks && pageIdx < pages.length - 1 && blocks.length && pageFilled(pg.items, pg.height)) {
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
    delete ir.messages;
    return ir;
  }

  function regionIndex(regions, region) {
    const i = regions.indexOf(region);
    return i < 0 ? 0 : i;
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
    return out;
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
      if (g.x1 - g.x0 < pg.width * 0.45) continue;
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
      const runs = [];
      for (const b of bandsAll) {
        const last = runs[runs.length - 1];
        if (last && Math.abs(last[last.length - 1].y - b.y) < maxRunGap) last.push(b);
        else runs.push([b]);
      }
      for (const bands of runs) {
        /* 单行带也可以是合法表格（只有一条数据行的表），不能因为"只有 1 行"丢掉 */
        if (!bands.length) continue;
        /* 列锚点：取单元格数最多的那条带（通常是表头）*/
        let anchorBand = bands[0];
        for (const b of bands) if (b.cells.length > anchorBand.cells.length) anchorBand = b;
        if (anchorBand.cells.length < 3) continue;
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
        tables.push({
          top: Math.min.apply(null, bands.map(b => b.lo)),
          bot: Math.max.apply(null, bands.map(b => b.hi)),
          grid: grid, colCount: colCount, walls: walls, quality: 1, fromRules: true
        });
      }
    }
    if (!tables.length) return null;
    /* 按视觉顺序（页面自上而下）返回 */
    tables.sort((a, b) => yUp ? (b.top - a.top) : (a.top - b.top));
    return tables;
  }

  /** 把区域里的文字变成块（不合并分栏容器，供"表格页"使用）*/
  function flatBlocksOf(regions, bodySize) {
    const out = [];
    for (const region of regions || []) {
      const lines = region.lines || [];
      if (!lines.length) continue;
      const segs = segmentTableAndText(lines);
      for (const seg of segs) {
        if (seg.kind === 'table') {
          const block = tableToIR(seg.table, bodySize);
          if (block) out.push(block);
          continue;
        }
        const paras = linesToParagraphs(splitLinesByGaps(seg.lines));
        for (const para of paras) {
          const b = paragraphToIR(para, bodySize, region);
          if (b) out.push(b);
        }
      }
    }
    return out;
  }

  function tableToIR(t, bodySize) {
    if (!t || !t.grid || !t.grid.length) return null;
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
    const colCount = (rows[0] || []).length;
    if (gx1 > gx0 && walls.length + 1 === colCount) {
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
    __cellTextOf: cellTextOf
  };
});
