/* render-pdf-inplace.js — 原版式 + 可选中矢量译文（路线 C）
 *
 * 思路（不解析原 PDF，避免 xref/对象流的坑）：
 *   ① 用 pdf.js 把原 PDF 每页画成图片 → 作为新 PDF 的**整页底图**
 *      → 版式 100% 保真（图、表、公式、页眉页脚都在原位）
 *   ② 在每个原文字块上盖一个白色矩形（盖掉原文）
 *   ③ 在**同一位置**用真正的文字对象写译文，字体内嵌（Identity-H）
 *      → 译文可选中、可搜索、可复制
 *
 * 与"图片型叠加"的区别：译文不是画在像素上，而是 PDF 文字对象，
 * 所以能选中/搜索；与"结构重建"的区别：完全不做分栏/表格推断。
 *
 * 依赖：pdf-font.js（TTF 解析 + PDF 字体对象）、浏览器 canvas、pdf.js
 */
(function (root) {
  'use strict';

  function enc(str) {
    const s = String(str);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  }

  /**
   * 把每页的"行"合并成"段落块"，并把坐标统一成 **页面 y 轴向下（从页面顶部算）**。
   *
   * 【坐标系·必读】pdf-extract 的 pageMeta 行坐标有两种口径：
   *   yUp=false → 行已经是页面 y 向下坐标（pdf.js 给了 pageHeight 的 PDF），偏移 0；
   *   yUp=true  → analyzePage 用"内容最高项的 y1"当锚点翻转（layout.js:637），
   *                行 y 从内容顶算起，不是页面顶！必须加回偏移：
   *                off = pageHeight - yTop
   * 真实故障（已用 .dl/pagesprobe.js 的几何数据确认）：
   *   旧代码把 y 当"页面 y 向上"用 `H - (y+size)` 翻转，结果整页内容上下镜像、
   *   且因锚点不同整体上移 —— 渲染出来中文全部错位、盖不住原文。
   *
   * 合并条件（保守）：同一起始 x（±6pt）、垂直间距 < 1.15 倍字号。
   * 块有两个用途：① 翻译单元（整段翻译质量远好于逐行）
   *               ② 涂白 / 写译文的位置框
   */
  /* ---- 参考文献条目合并 ----
   * 参考文献一行一行翻译会得到"作者名中文标题 + 英文期刊 + 页码碎片"的中英混杂
   * （真实故障：jk 综述第 6 页整页乱码式混排），必须先把一个条目的若干行并成
   * 一整块再翻。判据保守：只有"以作者名（可带编号）开头"才认条目，续行要求
   * 同列、紧邻、且像条目内容（年份/卷期/et al/数字开头）。正文不会被误并。 */
  function refEntryStart(t) {
    const s = String(t || '').trim();
    if (!s) return false;
    if (/^\[\d+\]/.test(s)) return true;
    return /^(?:\d{1,3}\.\s*)?[A-ZÀ-Ž][A-Za-z'’\-À-ž]+(?:\s+[A-Z]{1,4})[.,]/.test(s);
  }
  function refContLine(t) {
    const s = String(t || '').trim();
    if (!s) return false;
    if (/\b(?:19|20)\d{2}\b/.test(s)) return true;
    if (/\d+\s*\(\s*\d+\s*\)\s*:\s*\d/.test(s)) return true;
    if (/\bet al\b/i.test(s)) return true;
    if (/;\s*\d+\s*[:,-]/.test(s)) return true;
    return false;
  }
  function buildBlocks(pages) {
    return (pages || []).map(p => {
      const H = p.height || 842;
      const rawLines = (p.lines || []).filter(l => l && l.text && String(l.text).trim());
      /* 页面偏移：yUp=false 的行本来就是页面坐标；yUp=true 的行是内容锚定坐标 */
      const off = (p.yUp === false) ? 0 : ((p.yTop > 0) ? (H - p.yTop) : 0);
      /* 阅读顺序交给 layout.orderByColumns（带 → 先左栏后右栏）。
       * 它内部按 byTop 排序，约定输入是"y 轴向上（页底算）"，所以先把
       * 每行归一化成页面 y 向上坐标（yup = H - 页顶 - 字号），排完再用
       * 回原来的页面 y 向下顶部（_top）。不这样做的话双栏页会左右交替读
       * （真实故障：一句话左半句在左栏、右半句在右栏）。 */
      const yupLines = rawLines
        .map(l => {
          const size = l.size || 10;
          const x1 = (l.x1 != null) ? l.x1 : (l.x + Math.max(40, String(l.text).length * size * 0.5));
          return { x: l.x, y: H - (off + l.y + size), top: off + l.y, size: size, x1: x1, text: String(l.text).trim(), segs: l.segs || null };
        });
      /* 大字号行（标题）被 pdf-extract 抽走了，不在 p.lines 里；原位路线
       * 必须补译叠加，否则底图英文标题直接露出（真实故障：Frontiers 首页）。
       * 几何是原始方向：yUp 页锚点取 max(p.yTop, 各行 yTopRaw) 还原页面位置。 */
      const dispRows = (p.display || []).filter(d => d && d.txt && String(d.txt).trim());
      if (dispRows.length) {
        const anchor = (p.yUp === false) ? 0
          : Math.max(p.yTop || 0, Math.max.apply(null, dispRows.map(d => d.yTopRaw || 0)));
        for (const d of dispRows) {
          const top = (p.yUp === false) ? d.yTopRaw : (anchor - d.yTopRaw);
          const size = d.size || 14;
          const x = (d.x0 != null) ? d.x0 : 56;
          const x1 = (d.x1 != null) ? d.x1 : (x + Math.max(80, String(d.txt).length * size * 0.5));
          yupLines.push({ x: x, y: H - (top + size), top: top, size: size, x1: x1, text: String(d.txt).trim(), segs: null, display: true });
        }
      }
      const L = (typeof LingyiLayout !== 'undefined') ? LingyiLayout
        : (typeof window !== 'undefined' ? window.LingyiLayout : null);
      /* 全宽大字号行不进分栏排序（会把两栏并成一栏），单独按视觉 y 插回。 */
      const dispLines = yupLines.filter(l => l.display);
      const bodyLines = yupLines.filter(l => !l.display);
      const orderedBody = (L && L.orderByColumns) ? L.orderByColumns(bodyLines, p.width)
        : bodyLines.slice().sort((a, b) => (b.y - a.y) || (a.x - b.x));
      const ordered = orderedBody.slice();
      dispLines.sort((a, b) => b.y - a.y);
      for (const d of dispLines) {
        let idx = orderedBody.length;
        for (let i = 0; i < orderedBody.length; i++) {
          if (orderedBody[i].y < d.y) { idx = i; break; }
        }
        ordered.splice(idx, 0, d);
      }
      const lines = ordered;

      const blocks = [];
      let cur = null;
      /* 人名列表（作者行、引文署名）：不翻译、不产块——底图英文原名原样保留，
       * 零 API 调用、零错乱（真实故障：作者行被引擎整批重排成
       * ", Cui Li, Xiaomin Zhou,Kemei Wu, Miaomiao Wan"）。判据：≥2 个
       * 逗号分隔的词条、每条都是"名+姓（或首字母）"两词形态、整行无数字。
       * 单词条（Background, Methods 这类标题）不满足两词形态，不会误伤。 */
      const isNameList = (t) => {
        const s = String(t || '').trim().replace(/[，、]/g, ',').replace(/\band\b/gi, ',');
        if (s.length < 12 || s.length > 200) return false;
        if (/\d/.test(s)) return false;
        const parts = s.split(',').map(x => x.trim()).filter(Boolean);
        if (parts.length < 2) return false;
        /* "E. Li" 这类首字母缩写名（真实故障：引文署名 "E. Li, Ying Li, …"
         * 因句点不匹配旧正则而漏判，整行发给引擎被翻成中文并重排）。 */
        const tok = /^[A-ZÀ-Ž](?:[a-z'’-]+|\.)(\s+[A-ZÀ-Ž][A-Za-z'’-]*){0,3}$/;
        return parts.every(x => tok.test(x));
      };
      /* 元数据行不翻译（底图原样保留）：① "*名字"这类通讯作者星标行
       * （真实故障：引擎把 "*, Huiqin Zhou" 翻成 "*通讯作者"，名字还丢了）；
       * ② 含邮箱的行（真实故障：通讯邮箱行被翻得七零八落）。 */
      const isMetaline = (t) => {
        const s = String(t || '').trim();
        if (!s) return false;
        if (/^\*[,，\s]*[A-ZÀ-Ž][a-z'’-]+(\s+[A-ZÀ-Ž][A-Za-z'’-]*)*$/.test(s)) return true;
        if (/@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/.test(s)) return true;
        return false;
      };
      for (const l of lines) {
        /* 表格行/多列行：每格一个块，各自翻译并放回原格，保住列对齐。
         * 纯数字/符号格与基因号格（无连续小写字母、≤12 字符）不产块——
         * 底图原字保留，省请求、零风险。格矩形横向内缩 1pt，护住竖线。 */
        if (l.segs && l.segs.length > 1) {
          if (cur) { blocks.push(cur); cur = null; }
          const size = l.size;
          for (const sg of l.segs) {
            const t = String(sg.t || '').trim();
            if (!t) continue;
            if (isNameList(t)) continue;
            if (isMetaline(t)) continue;
            if (/^[\d\s.,;:()%+\-=±×*\/<>°]+$/.test(t)) continue;
            if (/^[A-Za-z0-9][A-Za-z0-9\-. ]*$/.test(t) && !/[a-z]{2,}/.test(t) && t.length <= 12) continue;
            blocks.push({
              x: Math.round((sg.x + 1) * 10) / 10,
              y: Math.round(l.top * 10) / 10,
              yEnd: l.top + size,
              x1: Math.max(sg.x + 1, sg.x1 - 1),
              maxRight: Math.max(sg.x + 1, sg.x1 - 1),
              size: size,
              text: t,
              narrow: true
            });
          }
          continue;
        }
        /* 整行人名（引文署名、作者行）：不产块，底图英文原名原样保留
         * （此前只挡 segs 分格，普通行漏挡，引文署名仍发引擎还引发并段）。 */
        if (isNameList(l.text) || isMetaline(l.text)) {
          if (cur) { blocks.push(cur); cur = null; }
          continue;
        }
        /* 纯符号行（真实故障：通讯作者的星号 "*" 独立成行，普通行分支
         * 没有符号过滤，引擎把 "*" 翻成 "*通讯作者" 还把名字丢了）。
         * 正在合并参考文献时不跳过（条目续行可能是 "2023;12:1-5." 形态）。 */
        if (!(cur && cur.ref) && /^[\d\s.,;:()%+\-=±×*\/<>°]+$/.test(String(l.text).trim())) {
          if (cur) { blocks.push(cur); cur = null; }
          continue;
        }
        /* 参考文献：新条目开始 → 关掉当前块（含正在合并的参考文献块） */
        if (refEntryStart(l.text)) {
          if (cur) { blocks.push(cur); cur = null; }
          cur = {
            x: Math.round(l.x * 10) / 10,
            y: Math.round(l.top * 10) / 10,
            yEnd: l.top + l.size,
            x1: l.x1,
            maxRight: l.x1,
            size: l.size,
            text: l.text,
            ref: true
          };
          continue;
        }
        /* 正在合并参考文献：同列/悬挂缩进、紧邻、像条目内容的行并进当前条目 */
        if (cur && cur.ref) {
          const hang = l.x >= cur.x - 6 && l.x <= cur.x + Math.max(14, cur.size * 2.2);
          const closeY = (l.top - cur.yEnd) < Math.max(3.2, l.size * 1.15);
          const pureNum = /^\d{1,3}\.\s*$/.test(String(l.text).trim());
          const cont = hang && closeY && !pureNum &&
            (refContLine(l.text) || /^[a-z(0-9]/.test(String(l.text).trim()));
          if (cont) {
            cur.text += ' ' + String(l.text).trim();
            cur.yEnd = l.top + l.size;
            cur.x1 = Math.max(cur.x1, l.x1);
            continue;
          }
          blocks.push(cur);
          cur = null;
        }
        if (cur) {
          /* 小标签行（EDITED BY / *CORRESPONDENCE / CITATION…）自成一块，
           * 不与上下行合并：合并会把"美国埃默里大学 *通讯作者 Miaomiao Wan"
           * 煮成一锅（真实故障：Frontiers 首页侧栏标签粘到下一行）。 */
          const labelLike = (t) => {
            const s = String(t || '').trim();
            if (s.length < 2 || s.length > 28) return false;
            if (/^\*?[A-Z][A-Z\s:&()/\-']+$/.test(s)) return true;
            return false;
          };
          const sameIndent = Math.abs(l.x - cur.x) <= 6;
          /* 首行缩进：后续行比首行更靠左、且首行已经排到接近右边界，
             说明它们属于同一段（期刊首行缩进 1~2 个字）。
             不合并的话段落会被切成一块块，译文只能塞进一两行而被截断。 */
          const indentBack = (l.x < cur.x) && (cur.x - l.x) <= Math.max(12, cur.size * 2.6) &&
            (cur.x1 >= cur.maxRight - Math.max(6, cur.size * 2.2));
          const closeY = (l.top - cur.yEnd) < Math.max(3.2, l.size * 1.15);
          if (labelLike(cur.text) || labelLike(l.text)) {
            blocks.push(cur);
            cur = null;
          } else if (closeY && (sameIndent || indentBack)) {
            const prev = cur.text;
            const next = l.text;
            const needSpace = /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9(]/.test(next);
            cur.text = prev + (needSpace ? ' ' : '') + next;
            cur.yEnd = l.top + l.size;
            cur.x1 = Math.max(cur.x1, l.x1);
            cur.maxRight = Math.max(cur.maxRight, l.x1);
            /* 合并后块左边界取更靠左的那个（正文左边界） */
            if (l.x < cur.x) cur.x = l.x;
            continue;
          } else {
            blocks.push(cur);
          }
        }
        /* 作者行/署名列表整行跳过：保留底图英文原名，避免引擎重排人名 */
        if (isNameList(l.text)) continue;
        cur = {
          x: Math.round(l.x * 10) / 10,
          y: Math.round(l.top * 10) / 10,
          yEnd: l.top + l.size,
          x1: l.x1,
          maxRight: l.x1,
          size: l.size,
          text: l.text
        };
      }
      if (cur) blocks.push(cur);

      /* 有的 PDF 把两条条目排在同一行（"…287. 41. Chiauzzi VA, Bu…"），
       * 合并时会把两条并进一块；翻译前按"n. 作者名,"边界再切回独立条目。 */
      const final = [];
      for (const b of blocks) {
        if (!b.ref) { final.push(b); continue; }
        const parts = String(b.text).split(/(?<!\d)(?=\d{1,3}\.\s*[A-ZÀ-Ž][A-Za-z'’\-]+(?:\s+[A-Z]{1,4})[.,])/);
        for (const pt of parts) {
          if (pt && pt.trim()) {
            const nb = { x: b.x, y: b.y, yEnd: b.yEnd, x1: b.x1, maxRight: b.maxRight, size: b.size, text: pt.trim() };
            if (b.narrow) nb.narrow = true;
            final.push(nb);
          }
        }
      }

      return {
        number: p.number,
        width: p.width,
        height: p.height,
        blocks: final.map(b => ({
          x: b.x, y: b.y,
          w: b.narrow ? Math.max(5, b.x1 - b.x) : Math.max(40, b.x1 - b.x),
          h: Math.max(b.size * 1.1, b.yEnd - b.y),
          size: b.size,
          text: b.text,
          narrow: !!b.narrow
        }))
      };
    });
  }

  /**
   * 由"段落块"生成绘制指令（白底矩形 + 每行文字）。
   *
   * 输入块的坐标是 **y 轴向下（从页面顶部算）**（由 buildBlocks 保证）；
   * PDF 内容流是 **y 轴向上（从页面底部算）**，所以这里做一次转换：
   *   矩形底边  = 页高 - (块顶 + 块高)
   *   首行基线  = 页高 - 块顶 - 0.92×字号（略微下沉，让字形落在框内）
   * 之后每行基线减去行高（在 PDF 里就是往下走）。
   *
   * @param {Object} info 单页 { blocks:[{x,y,w,h,size,text}] }
   * @param {number} pageH 页高（pt）
   * @param {Object} F     LingyiPdfFont
   * @param {Object} font  parseTtf 结果
   * @param {Map}    used  字形使用记录（会被填充）
   * @returns {Array} ops
   */
  function buildOps(info, pageH, F, font, used) {
    const ops = [];
    if (!info || !info.blocks) return ops;

    /* 先按纵向排序，并预先算出"当前块向下还能用到哪里"（下一个同列块的顶）。
     * 为什么需要：译文放不下时如果一味缩字号，缩到下限仍放不下就会**继续往下画**，
     * 压到下一块上，出现文字重叠（真实故障，已用渲染截图确认）。
     * 正确做法：允许向下方空白处延伸，但不越过下一个块；实在放不下再缩字号。 */
    const blocks = info.blocks
      .filter(b => b && b.text && String(b.text).trim())
      .slice()
      .sort((a, b) => a.y - b.y);

    const limitFor = (b, idx) => {
      let limit = pageH - 2;                       // 页面底部（y 向下坐标）
      for (let j = idx + 1; j < blocks.length; j++) {
        const nb = blocks[j];
        if (nb.y <= b.y) continue;
        const ox = Math.min(b.x + (b.w || 0), nb.x + (nb.w || 0)) - Math.max(b.x, nb.x);
        if (ox <= 2) continue;                     // 不同列，不算阻挡
        limit = Math.min(limit, nb.y - 1);
        break;
      }
      return Math.max(b.y + (b.size || 10), limit);
    };

    /* 版面统一字号（对标 WPS：同页正文一个字号）。
     * 真实故障：源 PDF 各行的字体大小有 8.5/9/9.5 的抖动，逐块按源字号画
     * 再加窄格各自缩字，导致左右两栏字号肉眼不一致。
     * 正文范围取 7–10.5pt 的众数；标题(>10.5)、图注/标签(<7)、表格窄格保持自身字号。 */
    const sizeCount = {};
    for (const b of blocks) {
      if (b.narrow) continue;
      if (b.size >= 7 && b.size <= 10.5) {
        const k = Math.round(b.size * 2) / 2;
        sizeCount[k] = (sizeCount[k] || 0) + 1;
      }
    }
    let bodyNorm = null;
    let bestCount = 0;
    for (const k in sizeCount) {
      if (sizeCount[k] > bestCount) { bestCount = sizeCount[k]; bodyNorm = parseFloat(k); }
    }

    for (let idx = 0; idx < blocks.length; idx++) {
      const b = blocks[idx];
      const bw = Math.max(b.narrow ? 4 : 12, b.w || (b.narrow ? 40 : 120));
      const bh = Math.max(4, b.h || (b.size || 10));
      const availBottom = limitFor(b, idx);
      const availH = Math.max(bh, availBottom - b.y);

      /* 白底：只盖原文字块本身 */
      ops.push({
        kind: 'rect',
        x: b.x - 0.6,
        y: pageH - (b.y + bh) - 0.6,
        w: bw + 1.2,
        h: bh + 1.2
      });

      /* 字号自适应：先利用下方空白，仍放不下再缩（不小于原字号 55%）*/
      const normBase = (bodyNorm && b.size >= 7 && b.size <= 10.5) ? bodyNorm : (b.size || 10);
      let size = Math.max(1, normBase);
      let lines = null;
      for (let attempt = 0; attempt < 7; attempt++) {
        lines = wrapWithFont(F, font, b.text, size, bw, used);
        const lh = size * 1.16;
        /* 单行块优先缩字号放一行，绝不折成两行：
         * 折行会把第二行画到相邻行的空白上（无白底遮挡），
         * 真实故障：作者名"卡塔日娜·扬科夫斯卡"比原名宽 1~2pt 就折出了孤字。 */
        if (attempt === 0 && lines.length > 1 && bh <= size * 1.35) {
          let s = size * 0.92, oneLine = null;
          while (s >= Math.max(1, (b.size || 10) * 0.55)) {
            const ls = wrapWithFont(F, font, b.text, s, bw, used);
            if (ls.length === 1) { oneLine = ls; break; }
            s *= 0.92;
          }
          if (oneLine) { lines = oneLine; size = s; break; }
        }
        if (lines.length * lh <= availH + lh * 0.35) break;
        const next = size * 0.92;
        if (next < (b.size || 10) * 0.55) { size = next; lines = wrapWithFont(F, font, b.text, size, bw, used); break; }
        size = next;
      }
      /* 行距填充（对标 WPS：段落占满原文高度，不留大片空白）。
       * 真实故障：段落合并块的白底按原文高度盖掉整段，但译文行数更少、
       * 按固定 1.16 行距挤在块顶，底部留白一大片，看起来"段间距很大"。
       * 多行时把行距拉大到填满块高（上限 1.8 倍字号），且保证最后一行的
       * 基线不越过下一个同列块（宁可留白，不可压字）。 */
      let lh = size * 1.16;
      if (lines.length >= 2 && lines.length * lh < bh * 0.9) {
        const maxLh = (availBottom - 4 - (b.y + size)) / Math.max(1, lines.length - 1);
        const fillLh = Math.min(size * 1.8, bh / lines.length);
        if (maxLh >= size * 1.16) lh = Math.max(lh, Math.min(fillLh, maxLh));
      }
      let baseline = pageH - b.y - size * 0.92;
      let drawn = 0;
      for (const ln of lines) {
        /* 到底线就停：宁可截断也不画到下一个块上（重叠比截断更糟）*/
        if (drawn > 0 && (b.y + size + drawn * lh) > availBottom + 2) break;
        if (ln && ln.trim()) {
          ops.push({
            kind: 'text',
            x: b.x,
            y: baseline,
            size: size,
            hex: F.encodeText(font, ln, used)
          });
        }
        baseline -= lh;
        drawn++;
      }
    }
    return ops;
  }

  /**
   * 用真实字体度量折行（中文按字、西文按词），返回 { lines, width }
   */
  function wrapWithFont(F, font, text, size, maxW, used) {
    const out = [];
    let line = '';
    let lineW = 0;
    const tokens = String(text || '').match(/[\u2e80-\u9fff\u3000-\u303f\uff00-\uffef]|[^\s\u2e80-\u9fff]+|\s+/g) || [];
    for (const tk of tokens) {
      const tw = F.textWidth(font, tk, size, used);
      if (lineW + tw > maxW && line.trim()) {
        out.push(line.replace(/\s+$/, ''));
        line = tk.trim() ? tk : '';
        lineW = tk.trim() ? tw : 0;
      } else {
        line += tk;
        lineW += tw;
      }
    }
    if (line.trim()) out.push(line.replace(/\s+$/, ''));
    return out.length ? out : [];
  }

  /**
   * 生成 PDF。
   * @param {Object} o
   * @param {Array}  o.pages  每页：{ width, height, pxW, pxH, jpeg, ops:[...] }
   *        ops: { kind:'rect', x,y,w,h } | { kind:'text', x,y,size,hex }
   * @param {Object} o.fontObjs buildFontObjects 的返回值
   * @param {string} [o.title]
   */
  function buildPdf(o) {
    const pages = o.pages;
    const fo = o.fontObjs;
    const chunks = [];
    let size = 0;
    const push = (d) => {
      const b = (d instanceof Uint8Array) ? d : enc(d);
      chunks.push(b);
      size += b.length;
    };
    const offsets = {};
    const markObj = (n) => { offsets[n] = size; };
    const beginObj = (n, dict) => { markObj(n); push(n + ' 0 obj\n' + dict); };
    const endObj = () => push('\nendobj\n');
    const streamObj = (n, dict, data) => {
      beginObj(n, dict.replace('__LEN__', String(data.length)));
      push('\nstream\n'); push(data); push('\nendstream'); endObj();
    };

    /* 对象编号
       1 Catalog, 2 Pages, 3 Info,
       4 Type0, 5 CIDFont, 6 Descriptor, 7 ToUnicode, 8 FontFile2,
       之后每页 3 个：Page / Contents / Image */
    const P0 = 9;
    const pageObj = i => P0 + i * 3;
    const contentObj = i => P0 + i * 3 + 1;
    const imageObj = i => P0 + i * 3 + 2;

    push('%PDF-1.5\n%\xE2\xE3\xCF\xD3\n');

    beginObj(1, '<< /Type /Catalog /Pages 2 0 R >>'); endObj();
    const kids = pages.map((p, i) => pageObj(i) + ' 0 R').join(' ');
    beginObj(2, '<< /Type /Pages /Count ' + pages.length + ' /Kids [' + kids + '] >>'); endObj();
    const title = String(o.title || 'PDF').replace(/[()\\]/g, ' ');
    beginObj(3, '<< /Title (' + title + ') /Producer (LingYi) >>'); endObj();

    /* --- 字体对象 --- */
    beginObj(4, fo.type0.replace('CIDFONT', '5').replace('TOUNI', '7')); endObj();
    beginObj(5, fo.cidFont.replace('FDFONT', '6')); endObj();
    beginObj(6, fo.descriptor.replace('FFILE', '8')); endObj();
    streamObj(7, '<< /Length __LEN__ >>', fo.toUnicode);
    /* FontFile2：/Length1 是**未压缩**字体长度（PDF 规范要求），
       若用 FlateDecode 压缩，还要加 /Filter。 */
    const fs = o.fontStream || { data: fo.fontFile2, filter: '' };
    streamObj(8,
      '<< /Length __LEN__ /Length1 ' + fo.fontFile2.length + ' ' + (fs.filter || '') + ' >>',
      fs.data);

    /* --- 每页 --- */
    pages.forEach((p, i) => {
      const W = Math.round(p.width), H = Math.round(p.height);
      beginObj(pageObj(i),
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + W + ' ' + H + ']' +
        ' /Resources << /XObject << /Im0 ' + imageObj(i) + ' 0 R >>' +
        ' /Font << /F1 4 0 R >> >>' +
        ' /Contents ' + contentObj(i) + ' 0 R >>');
      endObj();

      /* 内容流：先铺底图，再画白底与译文 */
      let cs = 'q\n' + W + ' 0 0 ' + H + ' 0 0 cm\n/Im0 Do\nQ\n';
      const rects = [];
      const texts = [];
      for (const op of (p.ops || [])) {
        if (op.kind === 'rect') rects.push(op);
        else if (op.kind === 'text') texts.push(op);
      }
      if (rects.length) {
        cs += 'q\n1 1 1 rg\n';
        for (const r of rects) {
          cs += num(r.x) + ' ' + num(r.y) + ' ' + num(r.w) + ' ' + num(r.h) + ' re\n';
        }
        cs += 'f\nQ\n';
      }
      if (texts.length) {
        cs += 'BT\n';
        let lastSize = null;
        for (const t of texts) {
          if (t.size !== lastSize) { cs += '/F1 ' + num(t.size) + ' Tf\n'; lastSize = t.size; }
          cs += '1 0 0 1 ' + num(t.x) + ' ' + num(t.y) + ' Tm\n<' + t.hex + '> Tj\n';
        }
        cs += 'ET\n';
      }
      const csBytes = enc(cs);
      streamObj(contentObj(i), '<< /Length __LEN__ >>', csBytes);

      /* 底图（JPEG 直接 DCTDecode） */
      streamObj(imageObj(i),
        '<< /Type /XObject /Subtype /Image /Width ' + p.pxW + ' /Height ' + p.pxH +
        ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length __LEN__ >>',
        p.jpeg);
    });

    const total = P0 + pages.length * 3;
    const xrefPos = size;
    let xref = 'xref\n0 ' + total + '\n0000000000 65535 f \n';
    for (let n = 1; n < total; n++) {
      xref += String(offsets[n] || 0).padStart(10, '0') + ' 00000 n \n';
    }
    push(xref);
    push('trailer\n<< /Size ' + total + ' /Root 1 0 R /Info 3 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n');

    const out = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.length; }
    return out;
  }

  function num(v) {
    const n = Number(v);
    if (!isFinite(n)) return '0';
    return (Math.round(n * 100) / 100).toString();
  }

  /**
   * 用 Deflate 压缩字节（浏览器 CompressionStream）。
   * 字体 9.3MB 压完通常 5~6MB；不可用时返回 null，调用方退回未压缩。
   */
  async function deflate(bytes) {
    try {
      if (typeof CompressionStream === 'undefined') return null;
      const cs = new CompressionStream('deflate');
      const stream = new Blob([bytes]).stream().pipeThrough(cs);
      const buf = await new Response(stream).arrayBuffer();
      return new Uint8Array(buf);
    } catch (e) { return null; }
  }

  /**
   * 主流程：生成"原版式 + 可选中译文"PDF
   *
   * @param {Object} o
   * @param {Uint8Array} o.pdfBytes 原 PDF
   * @param {Object}   o.pdfjs
   * @param {Array}    o.pages  [{ number, width, height, blocks:[{x,y,w,h,size,text}] }]
   * @param {Uint8Array} o.fontBytes 字体文件（用户选择，如 simhei.ttf）
   * @param {number}   [o.scale=1.6]
   * @param {number}   [o.quality=0.8]
   * @param {boolean}  [o.compressFont=true]
   * @param {Function} [o.onProgress]
   */
  async function renderInPlace(o) {
    const F = root.LingyiPdfFont;
    if (!F) throw new Error('缺少 pdf-font 模块');
    const pdfjs = o.pdfjs;
    if (!pdfjs) throw new Error('缺少 pdf.js');
    if (!o.fontBytes) throw new Error('缺少字体文件：请选择一个中文字体（如 C:\\Windows\\Fonts\\simhei.ttf）');

    const font = F.parseTtf(o.fontBytes, o.fontFace || 0);
    const used = new Map();
    const scale = o.scale || 1.6;
    const quality = o.quality == null ? 0.8 : o.quality;

    const doc = await pdfjs.getDocument({ data: o.pdfBytes.slice(0) }).promise;
    const total = doc.numPages;
    const metaByNum = new Map((o.pages || []).map(p => [p.number, p]));
    const outPages = [];

    for (let n = 1; n <= total; n++) {
      const page = await doc.getPage(n);
      const vp = page.getViewport({ scale: scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;

      const info = metaByNum.get(n);
      const pageW = info ? info.width : vp.width / scale;
      const pageH = info ? info.height : vp.height / scale;
      const ops = buildOps(info, pageH, F, font, used);

      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      const bin = atob(b64);
      const jpeg = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) jpeg[i] = bin.charCodeAt(i);

      outPages.push({
        width: pageW, height: pageH,
        pxW: canvas.width, pxH: canvas.height,
        jpeg: jpeg, ops: ops
      });
      if (o.onProgress) o.onProgress(n, total);
    }
    if (doc.destroy) { try { doc.destroy(); } catch (e) { } }

    const fontObjs = F.buildFontObjects(font, used);
    /* 字体流压缩：显著减小体积（9.3MB → 约 5~6MB），失败就退回原始字体 */
    let fontStream = { data: fontObjs.fontFile2, filter: '' };
    if (o.compressFont !== false) {
      const z = await deflate(fontObjs.fontFile2);
      if (z && z.length < fontObjs.fontFile2.length * 0.95) {
        fontStream = { data: z, filter: '/Filter /FlateDecode ' };
      }
    }
    const bytes = buildPdf({
      pages: outPages, fontObjs: fontObjs, title: o.title,
      fontStream: fontStream
    });
    return {
      bytes: bytes,
      pageCount: outPages.length,
      usedGlyphs: used.size,
      fontBytes: fontStream.data.length,
      fontRaw: fontObjs.fontFile2.length
    };
  }

  root.LingyiPdfInPlace = {
    renderInPlace: renderInPlace,
    buildBlocks: buildBlocks,
    buildOps: buildOps,
    buildPdf: buildPdf,
    wrapWithFont: wrapWithFont
  };
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
