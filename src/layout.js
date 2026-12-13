/* ============================================================================
 * 灵译 · 版面几何工具 (layout.js)
 * ----------------------------------------------------------------------------
 * 供 PDF 结构抽取使用：行聚类、空白割缝分析、区域树（阅读顺序）、表格栅格识别。
 * 纯数学工具，无外部依赖，可在 Node 与浏览器中运行。
 * © 2026 灵译 LingYi · 个人使用免费，商业使用需授权（见 LICENSE）
 * ========================================================================== */
(function (root, factory) {
  const mod = factory();
  if (typeof module === 'object' && module.exports) module.exports = mod;
  root.LingyiLayout = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const EPS = 0.4;

  /* ------------------------------------------------------------------ 基础 */

  function width(it) { return it.x1 - it.x0; }
  function height(it) { return it.y1 - it.y0; }
  function centerY(it) { return (it.y0 + it.y1) / 2; }
  function centerX(it) { return (it.x0 + it.x1) / 2; }

  function unionBox(items) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const it of items) {
      if (it.x0 < x0) x0 = it.x0;
      if (it.y0 < y0) y0 = it.y0;
      if (it.x1 > x1) x1 = it.x1;
      if (it.y1 > y1) y1 = it.y1;
    }
    return { x0, y0, x1, y1 };
  }

  /** 两个区间重叠长度 */
  function overlap1d(a0, a1, b0, b1) {
    return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
  }

  /**
   * 一行有多少字"横跨" [gx0, gx1] 这个竖直切口
   * 重叠超过行高 60% 才认为真的跨栏（避免标点/边界误差）
   */
  function crossingCount(items, gx0, gx1) {
    let n = 0;
    for (const it of items) {
      const ov = overlap1d(it.x0, it.x1, gx0, gx1);
      if (ov > 0 && ov > Math.min(width(it), (gx1 - gx0)) * 0.6) n++;
      else if (ov > 0 && it.x0 < gx0 && it.x1 > gx1) n++;
    }
    return n;
  }

  /* -------------------------------------------------------------- 1. 行聚类 */

  /**
   * 把文本片段按基线聚成行
   * @returns {Array<{items:Array,y0,y1,cy,size,x0,x1}>}
   */
  function groupLines(items) {
    const sorted = items.slice().sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0));
    const lines = [];
    let cur = [];
    let curKey = null;                    // 当前行参考的中心线
    let curSize = 0;
    for (const it of sorted) {
      const h = Math.max(0.5, height(it));
      const sz = it.size || h;
      if (!cur.length) { cur = [it]; curKey = it.y0 + h * 0.72; curSize = sz; continue; }
      const ref = curKey;
      const tol = Math.max(1.6, Math.min(curSize, sz) * 0.45, h * 0.35);
      const key = it.y0 + h * 0.72;
      /* 上标/下标（作者名的番号 1、2,3，单位标记 *、†）比正文小、基线抬高，
       * 按行高容差判会掉成独立的一行，最终在 Word 里变成一行孤零零的数字
       * （真实故障：Nature 首页 "1,5" "8,9" 各自成段）。这里把它们并回
       * 紧邻的上一行。 */
      const prevX1 = cur.reduce((m, x) => Math.max(m, x.x1), -Infinity);
      const isScript = sz <= curSize * 0.8 && Math.abs(key - ref) <= curSize * 0.62 &&
        it.x0 >= prevX1 - curSize * 1.5 && it.x0 <= prevX1 + curSize * 2.2;
      if (isScript) {
        it._script = true;
        cur.push(it);
        continue;
      }
      if (Math.abs(key - ref) <= tol) {
        cur.push(it);
        curSize = Math.max(curSize, sz);
        // 用高度加权平均更新基线，长片段权重更大
        const wsum = cur.reduce((a, x) => a + Math.max(1, width(x)), 0);
        curKey = cur.reduce((a, x) => a + (x.y0 + Math.max(0.5, height(x)) * 0.72) * Math.max(1, width(x)), 0) / wsum;
      } else {
        lines.push(finishLine(cur, curSize));
        cur = [it]; curKey = key; curSize = sz;
      }
    }
    if (cur.length) lines.push(finishLine(cur, curSize));
    lines.sort((a, b) => a.y0 - b.y0);
    return lines;
  }

  function finishLine(items, size) {
    const s = items.slice().sort((a, b) => a.x0 - b.x0);
    const box = unionBox(s);
    const sz = s.map(x => x.size || height(x)).sort((a, b) => b - a)[Math.floor(s.length / 3)] || size;
    const gap = lineMaxGap(s);
    return {
      items: s, y0: box.y0, y1: box.y1, cy: (box.y0 + box.y1) / 2,
      x0: box.x0, x1: box.x1, size: sz, gaps: gap
    };
  }

  /** 行内最大空白间隔（用于表格/多栏识别） */
  function lineMaxGap(items, minGap) {
    minGap = minGap == null ? 2 : minGap;
    let maxGap = 0, at = null;
    for (let i = 1; i < items.length; i++) {
      const g = items[i].x0 - items[i - 1].x1;
      if (g > maxGap) { maxGap = g; at = items[i - 1].x1; }
    }
    return { size: maxGap >= minGap ? maxGap : 0, at: at };
  }

  /** 行内所有 >= minGap 的空白段（用于切分单元格） */
  function lineGaps(items, minGap) {
    const gaps = [];
    for (let i = 1; i < items.length; i++) {
      const g = items[i].x0 - items[i - 1].x1;
      if (g >= (minGap == null ? 3 : minGap)) gaps.push({ from: items[i - 1].x1, to: items[i].x0, size: g, index: i });
    }
    return gaps;
  }

  /* -------------------------------------------------------- 2. 竖直切口检测 */

  /**
   * 找出竖直空白走廊（候选分栏中缝）。
   * 做法：把"有文字覆盖的 x 区间"合并，区间之间的空隙就是走廊。
   * 判据：走廊两侧都要有足够内容；被通栏标题挡住的部分按覆盖率折算权重。
   * @returns {Array<{x0,x1,width,coverage,score,mid,leftCount,rightCount}>}
   */
  function findVerticalGutters(items, opts) {
    opts = opts || {};
    const minGap = opts.minGap || 8;
    const minItems = opts.minItems || 2;
    if (!items.length) return [];

    // 1) 合并覆盖区间（合并后必须按 x 排序，否则空隙会算错）
    const sorted = items.slice().sort((a, b) => a.x0 - b.x0);
    const segs = [];
    for (const it of sorted) {
      const last = segs[segs.length - 1];
      if (last && it.x0 <= last.x1 + 0.01) { if (it.x1 > last.x1) last.x1 = it.x1; }
      else segs.push({ x0: it.x0, x1: it.x1 });
    }
    segs.sort((a, b) => a.x0 - b.x0);

    let yTop = Infinity, yBot = -Infinity, wsum = 0;
    for (const it of items) {
      if (it.y0 < yTop) yTop = it.y0;
      if (it.y1 > yBot) yBot = it.y1;
      wsum += (it.x1 - it.x0);
    }
    const totalH = Math.max(1, yBot - yTop);
    const lineH = Math.max(4, (wsum / items.length) * 0.14);

    // 2) 相邻覆盖区间之间就是候选走廊
    const candidates = [];
    for (let i = 0; i < segs.length - 1; i++) {
      const a = segs[i].x1, b = segs[i + 1].x0;
      if (b - a >= minGap) candidates.push({ x0: a, x1: b, width: b - a });
    }
    if (!candidates.length) return [];
    // 只评估最宽的若干个，避免在正文里挑出无意义的细小空隙
    candidates.sort((p, q) => q.width - p.width);
    const top = candidates.slice(0, 16);

    const out = [];
    for (const c of top) {
      const mid = (c.x0 + c.x1) / 2;
      const left = items.filter(it => it.x1 <= c.x0 + 0.5);
      const right = items.filter(it => it.x0 >= c.x1 - 0.5);
      if (left.length < minItems || right.length < minItems) continue;
      // 走廊之外的片段必须是"完整落在某一侧"，否则说明还有内容穿插
      if (left.length + right.length !== items.length) continue;
      // 覆盖率：不落在任何一侧、却横跨走廊中央的通栏内容会降低覆盖率
      let blockedH = 0;
      for (const it of items) {
        if (it.x0 < mid && it.x1 > mid) blockedH += Math.max(lineH, it.y1 - it.y0);
      }
      const coverage = Math.max(0, 1 - blockedH / totalH);
      const balance = Math.min(left.length, right.length) / Math.max(left.length, right.length);
      out.push({
        x0: c.x0, x1: c.x1, width: c.width, mid: mid,
        coverage: coverage, balance: balance,
        score: coverage * 4 + balance * 2 + Math.min(1, c.width / 60),
        leftCount: left.length, rightCount: right.length
      });
    }
    out.sort((p, q) => q.score - p.score);
    return out;
  }

  /* ------------------------------------------------------ 3. 区域树（阅读顺序） */

  /**
   * 分析一页的阅读顺序（支持"通栏标题 + 双栏正文"）：
   *   1) 先用中缝把内容切成 [栏带] 与 [通栏块]（允许少量通栏内容横跨中缝）
   *   2) 栏带内按 左栏 → 右栏 阅读
   *   3) 通栏块按它在页面上的纵向位置插回正确位置
   * @returns {Array<{lines, box, spanning, depth}>} 按阅读顺序排列的区域
   */
  /**
   * 兜底分栏：按"行首 x"聚类，找出**与主栏互不重叠的窄边注栏**。
   *
   * 为什么需要它：期刊（MDPI 等）常见「宽正文栏 + 窄左边注栏」，
   * 但走廊检测（findColumnCorridor）在这种情况下经常返回 null ——
   * 因为右边注栏里的长行会横跨候选中缝。一旦拿不到走廊，
   * analyzePage 就退回单栏，整页按 y 排序读取，
   * 正文与边注**逐行交替**，表现为"句子被截断"。
   *
   * 判据（保守）：
   *   · 至少 3 行落在某个"行首聚类"里（边注栏不会只有一两行）
   *   · 该聚类的 x 区间与主栏的 x 区间**不重叠**（关键，避免把同栏内的
   *     换行/缩进误判成另一栏）
   *   · 主栏行数明显更多（≥ 边注行的 1.2 倍）
   * @returns {Array|null} [边注行数组, 其余行数组]，顺序为"边注在前（若在左）"
   */
  function splitMarginalColumn(lines, opts) {
    if (!lines || lines.length < 8) return null;
    const minMinor = (opts && opts.minMinorLines) || 3;
    /* 1) 按行首 x 聚类（20pt 容差） */
    const clusters = [];
    for (const l of lines) {
      const found = clusters.find(c => Math.abs(c.x - l.x0) <= 20);
      if (found) { found.lines.push(l); found.x = (found.x * (found.lines.length - 1) + l.x0) / found.lines.length; }
      else clusters.push({ x: l.x0, lines: [l] });
    }
    if (clusters.length < 2) return null;
    /* 2) 主栏 = 行数最多的聚类 */
    clusters.sort((a, b) => b.lines.length - a.lines.length);
    const body = clusters[0];
    if (body.lines.length < minMinor * 1.2) return null;
    /* 3) 主栏的 x 覆盖范围 */
    const bodyX0 = Math.min.apply(null, body.lines.map(l => l.x0));
    const bodyX1 = Math.max.apply(null, body.lines.map(l => l.x1));
    /* 4) 找与主栏不重叠、且行数够的聚类 */
    for (let i = 1; i < clusters.length; i++) {
      const c = clusters[i];
      if (c.lines.length < minMinor) continue;
      if (c.lines.length >= body.lines.length) continue;
      const cX0 = Math.min.apply(null, c.lines.map(l => l.x0));
      const cX1P75 = percentile(c.lines.map(l => l.x1), 0.75);
      /* 【关键】不能用"最大 x1"判断重叠：边注栏偶尔有一两条很长的行
       * 越过正文起点（实测 MDPI 的版权声明就是），用最大值判据会整体失效。
       * 改用 P75 分位：只要绝大多数（75%）边注行都结束在正文起点左侧，
       * 就认为两栏是分开的。 */
      const separated = cX1P75 <= bodyX0 - 4;
      if (!separated) continue;
      const minor = c.lines.slice().sort((a, b) => a.y0 - b.y0);
      const rest = lines.filter(l => c.lines.indexOf(l) < 0);
      /* 边注在左 → 先输出边注；在右 → 先输出主栏 */
      return cX0 < bodyX0 ? [minor, rest] : [rest, minor];
    }
    return null;
  }

  /** 取分位数（用于"少数长行不影响整体判据"的重叠判断） */
  function percentile(arr, q) {
    if (!arr || !arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    const i = Math.min(s.length - 1, Math.max(0, Math.floor(s.length * q)));
    return s[i];
  }

  /**
   * 把"横跨宽空档"的行拆成多条。
   *
   * 为什么需要它：期刊版式里「窄左边注栏 + 宽正文栏」的两栏内容常常落在
   * 相同基线上，groupLines 只看 y 就把它们合并成一条行，其文本变成
   *   "Licensee MDPI, Basel, Switzerland.are not discussed"
   * 这正是用户看到"句子被截断"的真正原因。
   *
   * 为什么不在 groupLines 里做：表格单元格之间本来就是大空白，
   * 在那里加水平间距判据会破坏表格识别（实测 9 项失败）。
   * 所以只在"分栏判定失败"的兜底路径里做，且门槛随字号缩放：
   *   · 空档 ≥ max(20pt, 字号×2)（正文 10pt → 20pt；远大于词间距）
   *   · 该行总宽 ≥ 内容宽的 55%（否则不像"跨两栏"）
   *   · 空档左侧片段宽度 < 内容宽的一半（左边注窄）
   */
  /** 一行里被"宽空档"分隔出的块数（相邻片段间距 ≥ gapMin 才算一个分界） */
  function countCells(ln, gapMin) {
    const items = (ln.items || []).slice().sort((a, b) => a.x0 - b.x0);
    if (!items.length) return 0;
    let cells = 1;
    for (let i = 1; i < items.length; i++) {
      if (items[i].x0 - items[i - 1].x1 >= gapMin) cells++;
    }
    return cells;
  }

  /**
   * 页面"正文栏左边界"。
   *
   * 【为什么不用"宽行行首的中位数"】当整页每一行都是「边注 + 正文」合并行时，
   * 这些行都很宽，但它们行首都在边注起点（35.7）—— 中位数会得到 35.7，
   * 于是"起点在边界左侧"永远不成立，整页一条都拆不开（真实故障）。
   *
   * 改用统计法：收集所有"紧跟宽空档（≥20pt）之后"的片段起始 x，
   * 取出现最多的那个（6pt 分箱）。边注到正文的跳变正好落在这里，
   * 纯正文页则票数不足 → 返回 null，交给兜底路径。
   */
  function pageBodyLeft(lines, contentW) {
    const votes = {};
    for (const l of (lines || [])) {
      const items = (l.items || []).slice().sort((a, b) => a.x0 - b.x0);
      for (let i = 1; i < items.length; i++) {
        if (items[i].x0 - items[i - 1].x1 >= 20) {
          const bin = Math.round(items[i].x0 / 6) * 6;
          votes[bin] = (votes[bin] || 0) + 1;
        }
      }
    }
    let best = null, bestN = 0;
    for (const k of Object.keys(votes)) {
      if (votes[k] > bestN) { bestN = votes[k]; best = Number(k); }
    }
    if (best == null || bestN < 3) return null;
    /* 边界必须明显靠右（是"正文栏"而不是某个词间隙） */
    if (best < contentW * 0.15) return null;
    return best;
  }

  /**
   * 页面"栏分界中点"：直接按**片段级**的横向覆盖找空白走廊。
   *
   * 为什么不能按"行"找：期刊双栏的行经常被 groupLines 按 y 并成一条融合行
   * （左右栏同一基线，实测 y 只差 2.2pt），于是"行"几乎全是整页宽，
   * 按行算覆盖率永远算不出走廊（真实故障：Frontiers 论文第 6 页）。
   * 但**片段**是可靠的：左栏片段右缘 ≤290.7，右栏片段左缘恒为 304.9。
   *
   * 判据：内容宽 25%~78% 区间内，找"没有任何片段覆盖"的连续带（≥8pt，
   * 期刊栏间距实测 13~14pt；句内空格只有 2~3pt，不会形成 8pt 的净空），
   * 取最宽者；再要求走廊两侧各有 ≥10 个片段，避免把居中的短行误判成栏。
   */
  function pageColumnGutter(lines, contentW) {
    const ls = lines || [];
    if (ls.length < 8) return null;
    const raw = [];
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const l of ls) {
      /* 表格行不参与：表头单元格常横跨栏缝（实测 "Heterogeneity tests" 压在 265~346），
       * 会把整页唯一的走廊抹掉，导致"正文双栏 + 底部通栏表格"的页找不到栏。 */
      if (countCells(l, 20) >= 3) continue;
      for (const it of (l.items || [])) {
        raw.push(it);
        if (it.x0 < minX) minX = it.x0;
        if (it.x1 > maxX) maxX = it.x1;
        if (it.y0 < minY) minY = it.y0;
        if (it.y0 > maxY) maxY = it.y0;
      }
    }
    if (!isFinite(minX) || raw.length < 20) return null;
    /* 页眉页脚不参与：期刊页码常正好排在栏缝里（实测 "06" 落在 293.5~302），
     * 会把 14pt 的栏缝切碎成两段 3pt，导致找不到走廊。 */
    const H = Math.max(1, maxY - minY);
    const pad = H * 0.06;
    const all = raw.filter(it => it.y0 >= minY + pad && it.y0 <= maxY - pad);
    if (all.length < 15) return null;
    const W = Math.max(1, contentW || (maxX - minX));
    const bin = 2;
    const n = Math.ceil((W + 2) / bin);
    const cover = new Array(n);
    for (let i = 0; i < n; i++) cover[i] = 0;
    for (const it of all) {
      const a = Math.max(0, Math.floor((it.x0 - minX) / bin));
      const b = Math.min(n - 1, Math.ceil((it.x1 - minX) / bin) - 1);
      for (let i = a; i <= b; i++) cover[i]++;
    }
    const lo = Math.floor(n * 0.25);
    const hi = Math.ceil(n * 0.78);
    /* 容忍极少数"横跨栏缝"的零散片段：表格标题、跨栏图注实测会压到栏缝边缘
     * （第 6 页的 "Heterogeneity tests and Test for directi…" 伸到 299）。正文内部
     * 每个 x 会被几乎全部行覆盖（几十上百个片段），所以 3% 的容忍量不会误判。 */
    const tol = Math.max(1, Math.round(all.length * 0.03));
    let best = null, bestW = 0;
    for (let i = lo; i <= hi; i++) {
      if (cover[i] > tol) continue;
      let j = i;
      while (j + 1 <= hi && cover[j + 1] <= tol) j++;
      const w = (j - i + 1) * bin;
      if (w >= 8 && w > bestW) {
        bestW = w;
        best = minX + ((i + j + 1) * bin) / 2;
      }
      i = j;
    }
    if (best == null) return null;
    const leftN = all.filter(it => it.x1 <= best - 2).length;
    const rightN = all.filter(it => it.x0 >= best + 2).length;
    if (leftN < 10 || rightN < 10) return null;
    return best;
  }

  /**
   * 页面"栏起点"（用于**栏间几乎无空隙**的版式）。
   *
   * 期刊双栏的栏间距常常只有 4~8pt（排得紧），`pageBodyLeft` 要求"≥20pt 宽空档"
   * 因此一个票都收不到 → 返回 null → 整页被当成单栏、左右栏逐行交替，
   * 句子被拦腰截断（真实故障：Frontiers 论文第 6 页"讨论"整段读不通）。
   *
   * 这里改成统计**所有片段的左起点**：双栏页里右栏首字会整齐地落在同一 x 上
   * （每个右栏行贡献一票），这个 x 就是栏起点。只取页面中部 25%~78% 区间，
   * 并要求票数够多（≥6 且 ≥总行数的 12%）。
   */
  function pageColumnStart(lines, contentW) {
    const ls = lines || [];
    if (ls.length < 8) return null;
    const votes = {};
    let minX = Infinity;
    for (const l of ls) {
      const items = (l.items || []).slice().sort((a, b) => a.x0 - b.x0);
      if (!items.length) continue;
      if (items[0].x0 < minX) minX = items[0].x0;
      const x = Math.round(items[0].x0 / 2) * 2;
      votes[x] = (votes[x] || 0) + 1;
    }
    if (!isFinite(minX)) return null;
    const need = Math.max(6, Math.ceil(ls.length * 0.12));
    let best = null, bestN = 0;
    for (const k of Object.keys(votes)) {
      const x = Number(k);
      const rel = (x - minX) / Math.max(1, contentW);
      if (rel < 0.25 || rel > 0.78) continue;
      if (votes[k] > bestN) { bestN = votes[k]; best = x; }
    }
    if (best == null || bestN < need) return null;
    return best;
  }

  function splitWideGapLines(lines, contentW, minGap) {
    const gapBase = minGap || 20;
    /* 正文正文字号的中位数：用来区分"大字号标题"和正文。 */
    const sizes = (lines || []).map(l => l.size || 10).sort((a, b) => a - b);
    const medSize = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 10;

    /* 表格保护：真正的表格行是"被宽空档分隔出 ≥3 个单元格"的行。
     *
     * 【为什么不能数"片段数"】pdf.js 会把单词和空格拆成独立片段，
     * 所以普通正文行也常有 5~11 个片段 —— 用它判断会几乎每页都"像表格"，
     * 从而拒绝拆行（真实故障）。必须只数"宽空档分隔出来的单元格"。
     *
     * 而「边注 + 正文」合并行正好只有 **2 个单元格**，因此不会被误判。 */
    if (lines && lines.length >= 2) {
      const multi = lines.filter(l => countCells(l, gapBase) >= 3);
      if (multi.length >= Math.ceil(lines.length * 0.5)) {
        /* 再看这些行的第 2 个单元格起点是否稳定对齐（表格列的典型特征） */
        const starts = [];
        for (const l of multi) {
          const items = (l.items || []).slice().sort((a, b) => a.x0 - b.x0);
          let sec = null;
          for (let i = 1; i < items.length; i++) {
            if (items[i].x0 - items[i - 1].x1 >= gapBase) { sec = items[i].x0; break; }
          }
          if (sec != null) starts.push(Math.round(sec / 6) * 6);
        }
        const freq = {};
        starts.forEach(x => { freq[x] = (freq[x] || 0) + 1; });
        const maxFreq = Math.max.apply(null, Object.keys(freq).map(k => freq[k]).concat([0]));
        if (starts.length >= 3 && maxFreq >= Math.ceil(starts.length * 0.6)) {
          return lines;                    // 像表格 → 不拆
        }
      }
    }

    /* 正文栏左边界：优先在这里切，最稳。
     * 栏间距很窄（4~8pt）的版式收不到"宽空档"票，退一步用"右栏首字跳变的众数"，
     * 再退一步用"行首 x 的众数"。多个候选里挑真正能切开最多行的那个。*/
    const fusedCount = lines.filter(l => ((l.x1 || 0) - (l.x0 || 0)) > contentW * 0.6).length;
    const cands = [];
    const pushCand = (v) => { if (v != null && cands.indexOf(v) < 0) cands.push(v); };
    pushCand(pageBodyLeft(lines, contentW));
    pushCand(pageColumnGutter(lines, contentW));
    pushCand(pageColumnStart(lines, contentW));

    const cutAll = (bodyLeft) => {
      const out = [];
      let cuts = 0;
      for (const ln of lines) {
        const items = (ln.items || []).slice().sort((a, b) => a.x0 - b.x0);
        if (items.length < 2) { out.push(ln); continue; }
        /* 表格行（被宽空档分出 ≥3 格）不在这里切：切了表就散成两列文字 */
        if (countCells(ln, Math.max(20, gapBase)) >= 3) { out.push(ln); continue; }
        const spanW = (ln.x1 || 0) - (ln.x0 || 0);
        const sizeRef = ln.size || 10;
        /* 大字号（标题、刊头、摘要大标题）绝不按栏切开：
         * 期刊首页的通栏大标题被从栏缝切开后，译文会被分到左右两栏，
         * 读起来就是"IVF 与 ICSI / 临床试验"和"在无……的患者中"两截
         * （真实故障：Nature Medicine 那篇第 1 页）。 */
        if (sizeRef > medSize * 1.45) { out.push(ln); continue; }
        const gapMin = minGap || Math.max(20, sizeRef * 2);
        const jumpMin = Math.max(60, contentW * 0.15);

        /* ① 已知正文栏左边界：**只拆"起点在边界左侧"的行**（真正的跨栏）。
         *    不能在这一步之外乱切 —— 正文行内部常有双空格（宽度可到 20pt+），
         *    按"空档宽度"去切会把一句话切成两段，译文中间那句就丢了
         *    （真实故障，已用渲染截图确认）。
         *
         *    注意容差：正文段落的首行常有缩进（实测 x=166 与 x=188 两种），
         *    所以"从边界开始"要允许最多一个缩进量（约 2.5 倍字号），
         *    只允许 ±8pt 会漏掉所有缩进行，导致 "Accepted: ...In recent years," 这类拼接残留。 */
        let cutAt = null;
        const dbgCut = typeof process !== 'undefined' && process.env.CBDBG;
        if (bodyLeft != null) {
          if (items[0].x0 < bodyLeft - 24) {
            const tol = Math.max(8, sizeRef * 2.5);
            for (let i = 1; i < items.length; i++) {
              const nearBody = items[i].x0 >= bodyLeft - 8 && items[i].x0 <= bodyLeft + tol;
              const leftOfBody = items[i - 1].x1 <= bodyLeft - 2;
              if (nearBody && leftOfBody) { cutAt = i; break; }
            }
          }
          if (cutAt == null) { out.push(ln); continue; }   // 边界左侧起点的行才处理，其余原样保留
        } else {
          /* ② 边界未知（页面没有明显跨栏证据）时的兜底：
           *    要求整行几乎横跨全宽，且左块够窄（像栏而不是词间隙）。*/
          if (spanW < contentW * 0.75) { out.push(ln); continue; }
          for (let i = 1; i < items.length; i++) {
            const gap = items[i].x0 - items[i - 1].x1;
            const startJump = items[i].x0 - items[i - 1].x0;
            if (gap < gapMin && startJump < jumpMin) continue;
            const leftW = items[i - 1].x1 - items[0].x0;
            if (leftW < Math.max(20, contentW * 0.06) || leftW >= contentW * 0.5) continue;
            cutAt = i;
            break;
          }
        }

        if (cutAt == null) { out.push(ln); continue; }
        if (dbgCut) console.warn('CUT size=' + sizeRef + ' med=' + medSize + ' bodyLeft=' + bodyLeft + ' "' +
          items.slice(0, cutAt).map(function (i) { return i.str || i.t || ''; }).join('').slice(0, 26) + '"');
        out.push(finishLine(items.slice(0, cutAt), ln.size));
        out.push(finishLine(items.slice(cutAt), ln.size));
        cuts++;
      }
      /* 拆完可能顺序乱，重新按 y 排（同行按 x 排）*/
      out.sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0));
      return { out: out, cuts: cuts };
    };

    /* 逐个候选试；切开一半以上横向行就算成功（剩下的交给下游继续处理） */
    const need = Math.max(3, Math.round(fusedCount * 0.5));
    let bestRes = null;
    for (const cand of cands) {
      const r = cutAll(cand);
      if (!bestRes || r.cuts > bestRes.cuts) bestRes = r;
      if (r.cuts >= need) return r.out;
    }
    if (bestRes && bestRes.cuts > 0) return bestRes.out;
    /* 一条边界都收不到 → 走"无边界"兜底（要求整行几乎全宽） */
    const tail = cutAll(null);
    return tail.cuts > 0 ? tail.out : lines;
  }

  /**
   * 按「行宽」切出窄边注栏 —— 比"按行首 x 聚类"可靠得多。
   *
   * 为什么换判据：期刊页面的行首 x 有十几档（缩进、表格列、居中标题…），
   * 用 20pt 容差聚类会把正文拆成好几簇，"哪一簇是正文"就不稳定
   * （实测同一份 PDF 第 1 页能切、第 3/4 页切不开）。
   *
   * 新判据（几何上很硬，不需要调阈值）：
   *   1. 正文左边界 = **宽行**（宽度 ≥ 内容宽 35%）行首 x 的中位数
   *      —— 宽行一定是正文，边注栏不可能宽
   *   2. 边注行 = 整行都落在 `正文左边界 - 2pt` 之左的行（不重叠是硬条件）
   *   3. 边注行数 ≥ 4，且至少一条明显靠左（否则像正文末行而不是独立栏）
   *
   * @returns {Array|null} [边注行, 其余行]
   */
  function splitMarginalByWidth(lines, contentW, opts) {
    if (!lines || lines.length < 8) return null;
    const minMarg = (opts && opts.minMarginalLines) || 4;
    const wideThreshold = contentW * 0.35;

    const wideLines = lines.filter(l => (l.x1 - l.x0) >= wideThreshold);
    if (wideLines.length < 3) return null;
    const xs = wideLines.map(l => l.x0).sort((a, b) => a - b);
    const bodyLeft = xs[Math.floor(xs.length / 2)];
    if (!(bodyLeft > 0)) return null;

    const margLines = lines.filter(l => l.x1 <= bodyLeft - 2);
    if (margLines.length < minMarg) return null;

    const mMinX0 = Math.min.apply(null, margLines.map(l => l.x0));
    if (mMinX0 > bodyLeft - 24) return null;

    /* 边注栏必须是"竖着连成一块"的，不能把上方通栏大标题的末行也算进来：
     * 首页大标题最后一行很短（"clinical trial"，137pt），x1 落在正文左边界左侧，
     * 几何上与左侧日期框一模一样 —— 于是标题末行被切到左边注栏里，
     * 译文变成"IVF 与 ICSI / 临床试验"两截（真实故障：Nature Medicine 首页）。
     * 判据：按 y 排序后，与主体断开超过 2.5 行高的行不算这块边注。 */
    const byY0 = (a, b) => (a.y0 - b.y0) || (a.x0 - b.x0);
    const mSorted = margLines.slice().sort(byY0);
    const clusters = [];
    let curCluster = [];
    for (const l of mSorted) {
      const prev = curCluster[curCluster.length - 1];
      /* 用固定 26pt：边注框内部行距一般 18~24pt（要算成同一块），
       * 而大标题末行与边注框之间通常空出 35pt 以上（要断开）。
       * 不能用字号倍数——标题 26pt 的 2.5 倍 = 65pt，反而把标题拉回边注里。 */
      if (prev && (l.y0 - prev.y1) > 26) {
        clusters.push(curCluster);
        curCluster = [];
      }
      curCluster.push(l);
    }
    if (curCluster.length) clusters.push(curCluster);
    clusters.sort((a, b) => b.length - a.length);
    const marg = clusters[0] || [];
    if (marg.length < minMarg) return null;
    const inMarg = new Set(marg);

    const rest = lines.filter(l => !inMarg.has(l));
    if (!rest.length) return null;

    const byY = (a, b) => (a.y0 - b.y0) || (a.x0 - b.x0);
    return [marg.slice().sort(byY), rest.slice().sort(byY)];
  }

  function analyzePage(items, opts) {
    opts = opts || {};
    if (!items || !items.length) return [];
    /* y 轴方向先统一：真实 pdf.js 的项是 y 轴向上（页顶 y 大），
     * 而本模块所有排序/分栏都是按"y 轴向下"写的（y0 小 = 靠上）。
     * 不翻的话，区域内部的行序会变成"从下往上"，一整段文字倒着拼
     * （实测：某论文第 2 页左栏首段从页面底部开始往上读）。
     * 只有调用方显式给 yUp:true 才翻（合成向量本来就是 y 向下，不能翻）。 */
    if (opts.yUp === true) {
      let H = 0;
      for (const it of items) if (it.y1 > H) H = it.y1;
      if (!(H > 0)) H = 842;
      items = items.map(it => Object.assign({}, it, { y0: H - it.y1, y1: H - it.y0 }));
      opts = Object.assign({}, opts, { yUp: false });
    }
    const rawLines = groupLines(items);
    if (typeof process !== 'undefined' && process.env.LDBG) {
      const big = rawLines.filter(function (l) { return (l.size || 0) > 18; });
      console.warn('LDBG lines=' + rawLines.length + ' big=' + big.length + ' ' + big.map(function (l) {
        return Math.round(l.x0) + '-' + Math.round(l.x1) + '@' + Math.round(l.y0) + ':' +
          ((l.items || []).map(function (i) { return i.str || i.t || ''; }).join('')).slice(0, 22);
      }).join(' | '));
    }
    if (rawLines.length < 6) return [mkLineRegion(rawLines, 0)];

    /* ------------------------------------------------------------------
     * 第一步（关键）：先拆"横跨两栏的行"，再做任何分栏判断。
     *
     * 为什么必须最先做：期刊（MDPI 等）的窄左边注栏与宽正文栏常落在同一
     * 基线上，groupLines 只看 y 就把它们合并成一条行 —— 实测某论文的边注
     * 行 x1 一直延伸到 559（正文右边界），文本变成
     *   "Male Infertility: A Systematic Review.正文内容..."
     * 这样合并后边注与正文的 x 区间完全重叠，任何"两栏分离"判据都失效。
     *
     * 安全性：splitWideGapLines 内部有表格保护（整页像表格就完全不拆）。
     * ---------------------------------------------------------------- */
    const contentW = (opts && opts.pageWidth)
      ? opts.pageWidth
      : (Math.max.apply(null, items.map(i => i.x1)) - Math.min.apply(null, items.map(i => i.x0)));
    const initialLines = splitWideGapLines(rawLines, contentW, opts && opts.wideGap);

    /* 表格页保护（关键）：整页就是一张宽表时，绝不能先按栏切开。
     * 表格的每一行都是"被宽空档分隔的多个单元格"，分栏判据会把同一张表
     * 的左右两半当成两栏内容，表格于是被切成两列文字、列宽也算错
     * （真实故障：Frontiers 的 TABLE 1 整页表格被拆成 107pt + 115pt 两栏）。
     * 判据与 detectTable 一致：一行里被 ≥gapMin 空档分隔的单元格数 ≥3。
     * 注意必须用**拆行之前**的 rawLines 统计：splitWideGapLines 会把表格行
     * 按空档拆成单格行，拆完再数就只剩 1 格，保护形同虚设。 */
    const cellGap = Math.max(20, (opts && opts.gapMin) || 20);
    const tableyCount = rawLines.filter(l => countCells(l, cellGap) >= 3).length;
    if (tableyCount >= Math.max(6, Math.round(rawLines.length * 0.35))) {
      const all = mkLineRegion(initialLines, 0, true);
      if (all && all.lines.length) return [all];
    }

    // 在"片段级"找竖直走廊：分栏排版里，中缝上横跨的片段极少（通常只有通栏标题/公式）。
    /* 先试"窄边注栏切分"：对 MDPI 这类「宽正文 + 窄左边注」最可靠。
     *
     * 为什么要在走廊之前：实测该论文能找到一个（错误的）走廊位于正文内部
     * （x≈404），走廊分支先命中后边注切分永远不执行，整页仍是 1 个区域、
     * 正文与版权声明逐段交替。
     *
     * 优先用「按行宽」判据（几何硬条件），失败再退回「按行首 x 聚类」。 */

    /* 先试"按带分栏"：通栏行（标题/摘要/图注）当分界，带内先读左栏再读右栏。
     *
     * 为什么要在走廊之前：走廊要求贯穿整页，"顶部通栏 + 下方双栏"的期刊首页
     * 永远找不到贯穿走廊。找不到就直接退回"整页单栏"，正文按 y 排序后左右栏
     * 逐行交替（真实故障：一句话的左半句在左栏、右半句在右栏）。 */
    let banded = columnBands(initialLines, contentW, opts);
    /* 拆宽空档行之后，个别"横跨走廊但只差一点"的行会让走廊覆盖率统计失败
     * （参考文献页的悬挂缩进就是这样）。此时退回拆行前的行再判一次——columnBands
     * 内部有按走廊拆分拼接行的逻辑，能把 groupLines 并起来的跨栏行拆回两栏。 */
    if (!banded) banded = columnBands(rawLines, contentW, opts);
    if (banded) {
      const out = [];
      for (const band of banded.bands) {
        if (band.kind === 'span') {
          const r = mkLineRegion(band.lines.map(l => l.ref), out.length, true);
          if (r && r.lines.length) out.push(r);
        } else {
          const rl = mkLineRegion(band.left.map(l => l.ref), out.length, false);
          const rr = mkLineRegion(band.right.map(l => l.ref), out.length, false);
          if (rl && rl.lines.length) out.push(rl);
          if (rr && rr.lines.length) out.push(rr);
        }
      }
      if (out.length >= 2) return out;
    }

    /* 窄边注栏版式（MDPI 等）：正文宽、边注窄，按行宽切分还原成两栏。
     * 放在"按带分栏"之后：按带分栏只认"两侧都接近半版"的真双栏，
     * 不会抢走这种边注版式；反过来若它排在前面，真双栏页的左栏会被当成
     * 边注、右栏并进正文（实测参考文献页整页左右交替成一句话）。 */
    let marginal = splitMarginalByWidth(initialLines, contentW, opts);
    if (!marginal) marginal = splitMarginalColumn(initialLines, opts);
    if (marginal && marginal[0].length && marginal[1].length) {
      /* 期刊首页：左边一个窄框（收稿/上线日期）让"窄边注"判据成立，但右侧那一大块
       * 自己又是「通栏大标题 + 双栏正文」。直接按边注切开会把整页当一栏，
       * 标题被栏缝切开、正文左右栏逐行交替（真实故障：Nature Medicine 首页
       * "IVF 与 ICSI / 临床试验"）。所以对宽侧再判一次分带，能分出真双栏就用它。 */
      const sub = columnBands(marginal[1], contentW, opts);
      if (sub && sub.bands && sub.bands.some(function (b) { return b.kind === 'cols'; })) {
        const out = [mkLineRegion(marginal[0], 0, false)];
        for (const band of sub.bands) {
          if (band.kind === 'span') {
            const r = mkLineRegion(band.lines.map(function (l) { return l.ref; }), out.length, true);
            if (r && r.lines.length) out.push(r);
          } else {
            const rl = mkLineRegion(band.left.map(function (l) { return l.ref; }), out.length, false);
            const rr = mkLineRegion(band.right.map(function (l) { return l.ref; }), out.length, false);
            if (rl && rl.lines.length) out.push(rl);
            if (rr && rr.lines.length) out.push(rr);
          }
        }
        if (out.length >= 2) return out;
      }
      return [mkLineRegion(marginal[0], 0, false), mkLineRegion(marginal[1], 0, false)];
    }


    const corridor = findColumnCorridor(items, opts);
    if (!corridor) {
      /* 没找到走廊：用拆后的行构造区域（文本已不再跨栏拼接） */
      return [mkLineRegion(initialLines, 0)];
    }

    // 按走廊把片段分成 左 / 右 / 通栏
    const leftItems = [], rightItems = [], spanItems = [];
    for (const it of items) {
      const c = (it.x0 + it.x1) / 2;
      const leftPart = Math.max(0, Math.min(it.x1, corridor.x1) - Math.max(it.x0, corridor.x0));
      const w = Math.max(1, it.x1 - it.x0);
      if (leftPart / w > 0.25 && leftPart / w < 0.75) { spanItems.push(it); continue; }  // 明确横跨中缝
      if (c < corridor.x0) leftItems.push(it);
      else if (c > corridor.x1) rightItems.push(it);
      else spanItems.push(it);
    }
    const leftLines = groupLines(leftItems);
    const rightLines = groupLines(rightItems);
    /* ------------------------------------------------------------------
     * 走廊找到了，但两侧不对称（典型：MDPI 这类「宽正文栏 + 窄左边注栏」，
     * 左边注只有版权声明/投稿日期/DOI 十几行）。
     *
     * 原来的做法是"退回单栏"——结果整页按 y 排序读取，
     * 正文与边注逐行交替，读者看到的就是"句子被截断"。
     *
     * 正确做法：仍然按走廊切成两块独立文本（左边注块 + 右主栏块），
     * 这样各自的阅读顺序都是正确的。只有连"两侧都有内容"都不成立时，
     * 才真的退回单栏。
     * ---------------------------------------------------------------- */
    const leftOK = leftLines.length >= 3;
    const rightOK = rightLines.length >= 3;
    if (!leftOK && !rightOK) return [mkLineRegion(initialLines, 0)];
    if (!leftOK || !rightOK) {
      /* 一侧内容过少 → 只切两块，不要求平衡 */
      const minorItems = leftOK ? leftItems : rightItems;
      const majorItems = leftOK ? rightItems.concat(spanItems) : leftItems.concat(spanItems);
      const minorLines = groupLines(minorItems);
      const majorLines = groupLines(majorItems);
      if (minorLines.length && majorLines.length) {
        /* 边注栏在主栏左侧时先输出边注，否则先输出主栏 */
        return leftOK
          ? [mkLineRegion(minorLines, 0, false), mkLineRegion(majorLines, 0, false)]
          : [mkLineRegion(majorLines, 0, false), mkLineRegion(minorLines, 0, false)];
      }
      return [mkLineRegion(initialLines, 0)];
    }
    const ratio = Math.min(leftLines.length, rightLines.length) / Math.max(leftLines.length, rightLines.length);
    if (ratio < 0.2) {
      /* 行数悬殊但两侧都有内容：同样按两块切，而不是让它们交错 */
      const firstIsLeft = leftLines.length >= rightLines.length ? false : true;   // 主栏在前
      const major = leftLines.length >= rightLines.length ? leftLines : rightLines;
      const minor = leftLines.length >= rightLines.length ? rightLines : leftLines;
      return firstIsLeft
        ? [mkLineRegion(minor, 0, false), mkLineRegion(major, 0, false)]
        : [mkLineRegion(major, 0, false), mkLineRegion(minor, 0, false)];
    }

    // 通栏片段单独成行（按基线聚合）
    const spanLines = groupLines(spanItems);
    const box = unionBox(items);
    const colW = Math.max(
      Math.max.apply(null, leftItems.map(i => i.x1).concat([0])) - Math.min.apply(null, leftItems.map(i => i.x0).concat([Infinity])),
      Math.max.apply(null, rightItems.map(i => i.x1).concat([0])) - Math.min.apply(null, rightItems.map(i => i.x0).concat([Infinity]))
    );
    const out = [];
    const topLimit = box.y0 + (box.y1 - box.y0) * 0.06 + 6;
    const topSpans = spanLines.filter(l => l.y0 <= topLimit).sort((a, b) => a.y0 - b.y0);
    const midSpans = spanLines.filter(l => l.y0 > topLimit).sort((a, b) => a.y0 - b.y0);
    for (const l of topSpans) out.push(mkLineRegion([l], 0, true));

    const splitAt = midSpans.length ? midSpans[0].y0 : Infinity;
    for (const colLines of [leftLines, rightLines]) {
      let cur = [];
      /* 只在"第一次"遇到中部通栏行的位置切一刀。
       * 原写法在每一行都判断 l.y0 >= splitAt，导致 splitAt 之后
       * 每一行都单独成一个区域 —— 实测某页因此炸出 17 个碎片区域。 */
      let cutDone = false;
      for (const l of colLines) {
        if (!cutDone && l.y0 >= splitAt && cur.length) {
          out.push(mkLineRegion(cur, 0));
          cur = [];
          cutDone = true;
        }
        cur.push(l);
      }
      if (cur.length) out.push(mkLineRegion(cur, 0));
    }
    /* 中部的通栏行：把"相邻的"通栏行合并成一个区域。
     * 原来是每条通栏行单独成一个区域，页面上一有通栏内容
     * （表标题、公式、图注）就会炸出十几个碎片区域。 */
    let run = [];
    let prevY = null;
    for (const l of midSpans) {
      if (prevY != null && l.y0 - prevY > Math.max(12, (l.size || 10) * 2.2)) {
        if (run.length) out.push(mkLineRegion(run, 0, true));
        run = [];
      }
      run.push(l);
      prevY = l.y0;
    }
    if (run.length) out.push(mkLineRegion(run, 0, true));
    return out.length ? coalesceRegions(out, initialLines) : [mkLineRegion(initialLines, 0)];
  }

  /**
   * 合并"碎片区域"：把只有 1~2 行的区域并进它在垂直方向上最近的邻居。
   *
   * 为什么需要：走廊分支有时会把一页切成 5~7 个区域，其中若干只含一两行
   * （实测第 2 页：9/4/12/8/1/1/1 行）。这些碎片会**切断段落**，
   * 让输出出现大量一段一句话的碎块。
   */
  function coalesceRegions(regions, initialLines) {
    if (!regions || regions.length <= 2) return regions;
    const small = regions.filter(r => (r.lines || []).length <= 2);
    if (!small.length) return regions;

    const big = regions.filter(r => (r.lines || []).length > 2)
      .slice().sort((a, b) => a.box.y0 - b.box.y0);
    if (!big.length) return [mkLineRegion(initialLines, 0)];

    /* 每个碎片的行按 y 就近并入某个大区域 */
    for (const s of small) {
      const cy = (s.box.y0 + s.box.y1) / 2;
      let target = big[0];
      let best = Infinity;
      for (const b of big) {
        const d = Math.min(Math.abs(cy - b.box.y0), Math.abs(cy - b.box.y1));
        if (d < best) { best = d; target = b; }
      }
      target.lines = (target.lines || []).concat(s.lines || []);
    }
    /* 并入后按 y 重排，并重建区域（box/items 要跟着更新） */
    return big.map(b => {
      const ls = (b.lines || []).slice().sort((x, y) => x.y0 - y.y0);
      return mkLineRegion(ls, 0, !!b.spanning);
    });
  }

  /**
   * 找"分栏走廊"：一条竖直带，横跨它的片段数量最少。
   * 用覆盖率（走廊在纵向上的空白比例）与两侧平衡度打分。
   */
  function findColumnCorridor(items, opts) {
    opts = opts || {};
    if (items.length < 12) return null;
    // 候选：所有片段的左/右边界之间的空隙
    const pts = new Set();
    for (const it of items) { pts.add(it.x0); pts.add(it.x1); }
    const xs = [...pts].sort((a, b) => a - b);
    const minGap = opts.minGap || 12;

    let yTop = Infinity, yBot = -Infinity, wsum = 0;
    for (const it of items) {
      if (it.y0 < yTop) yTop = it.y0;
      if (it.y1 > yBot) yBot = it.y1;
      wsum += (it.x1 - it.x0);
    }
    const totalH = Math.max(1, yBot - yTop);
    const lineH = Math.max(4, (wsum / items.length) * 0.14);

    let best = null;
    // 依次放宽条件：先找"标准双栏"，找不到再找"一栏内容较少"的排版
    const passes = [
      { minCov: 0.55, minBal: 0.2 },
      { minCov: 0.42, minBal: 0.1 }
    ];
    for (const pass of passes) {
      for (let i = 0; i < xs.length - 1; i++) {
        const a = xs[i], b = xs[i + 1];
        if (b - a < minGap) continue;
        const mid = (a + b) / 2;
        let crossH = 0, crossN = 0, leftN = 0, rightN = 0;
        for (const it of items) {
          const c = (it.x0 + it.x1) / 2;
          if (it.x0 < mid && it.x1 > mid) { crossN++; crossH += Math.max(lineH, it.y1 - it.y0); }
          else if (c < mid) leftN++;
          else rightN++;
        }
        if (leftN < 4 || rightN < 4) continue;
        const coverage = Math.max(0, 1 - crossH / totalH);
        if (coverage < pass.minCov) continue;
        const balance = Math.min(leftN, rightN) / Math.max(leftN, rightN);
        if (balance < pass.minBal) continue;
        const score = coverage * 3 + balance * 1.5 - Math.min(1, crossN / 6);
        if (!best || score > best.score) {
          best = { x0: a, x1: b, mid: mid, coverage: coverage, balance: balance, crossN: crossN, score: score };
        }
      }
      if (best) break;
    }
    return best;
  }

  function analyzeLines(lines, depth, opts) {
    return analyzePage(lines.reduce((a, l) => a.concat(l.items), []), opts);
  }

  /**
   * 稳健的栏目横向范围：用"行左起点的众数"定左边界，再用靠近众数的行
   * 的右端点 90 分位定右边界。
   *
   * 为什么不用 min/max：期刊页底部常有一条横跨整页的页脚（跑页 + 网址），
   * 它会把"正文栏"的包围盒撑到整页宽，下游据此判成"通栏"→ 双栏被拍平
   * （真实故障：Frontiers 论文左窄右宽两栏变成一大段）。
   */
  function robustSpan(lines) {
    const ls = (lines || []).filter(l => l && (l.x1 - l.x0) > 0);
    if (!ls.length) return { x0: 0, x1: 0, width: 0 };
    const bin = 4;
    const votes = Object.create(null);
    for (const l of ls) {
      const k = Math.round(l.x0 / bin);
      votes[k] = (votes[k] || 0) + 1;
    }
    let bestK = null, bestV = -1;
    for (const k in votes) {
      const v = votes[k];
      if (v > bestV || (v === bestV && Number(k) < Number(bestK))) { bestV = v; bestK = Number(k); }
    }
    const left = bestK * bin;
    const near = ls.filter(l => Math.abs(l.x0 - left) <= Math.max(bin * 2, (l.size || 10) * 2.5));
    if (!near.length) near.push.apply(near, ls);
    const rights = near.map(l => l.x1).sort((a, b) => a - b);
    const x1 = rights[Math.min(rights.length - 1, Math.floor(rights.length * 0.9))];
    const x0 = Math.min(left, x1);
    return { x0: x0, x1: Math.max(x0, x1), width: Math.max(0, x1 - x0) };
  }

  function mkLineRegion(lines, depth, spanning) {
    const items = lines.reduce((a, l) => a.concat(l.items), []);
    const box = items.length ? unionBox(items) : { x0: 0, y0: 0, x1: 0, y1: 0 };
    const span = robustSpan(lines);
    return {
      lines: lines, items: items, box: box, span: span, depth: depth || 0,
      spanning: !!spanning, columnCount: 1,
      width: box.x1 - box.x0, height: box.y1 - box.y0
    };
  }

  /**
   * 兼容旧接口：区域内递归切分（保留给外部调用）
   */
  function regionize(items, depth, maxDepth) {
    return analyzePage(items, {});
  }

  /**
   * 通栏块与栏内块的顺序修正（analyzePage 已处理，保留给兼容调用）
   */
  function orderRegionsByFlow(regions) {
    return regions;
  }

  /* ------------------------------------------------------------ 4. 表格栅格 */

  /**
   * 判断一组行是否构成表格，若构成则生成 rows
   * 条件：≥2 行，每行 ≥2 个"列块"，且各行的列块左边界在容差内对齐
   */
  function detectTable(lines, opts) {
    opts = opts || {};
    const minCols = opts.minCols || 2;
    const minRows = opts.minRows || 2;
    /* 表题（"TABLE 2 …"）不是表格行：它横跨整表、文字很长（实测 74 字符），
     * 留着会把"单格最长字符数"这把尺子顶穿，导致整张表被判成正文。 */
    lines = (lines || []).filter(l => !/^\s*(?:TABLE|Table|FIGURE|Figure|Fig\.?|\u8868)\s*\d/i.test(
      (l.items || []).map(x => x.str).join('').trim()));
    if (lines.length < minRows) return null;

    // 每行按大空白切分成"列块"
    const rowsCells = [];
    for (const line of lines) {
      const gaps = lineGaps(line.items, Math.max(6, (line.size || 10) * 0.9));
      const cells = [];
      let start = 0;
      for (const g of gaps) {
        cells.push(line.items.slice(start, g.index));
        start = g.index;
      }
      cells.push(line.items.slice(start));
      /* 单格且很长 → 表注/脚注（实测 "MR, Mendelian randomization; IVW, Inverse
       * variance weighted." 60 字符），不是表格行，留着会把"单格最长"顶穿。 */
      if (cells.length === 1 && cells[0].map(x => x.str).join('').trim().length > 45) continue;
      /* 单格行：可能是折行的续行（表格格子文字太长会折成两行），
       * 也可能是普通正文行。这里先留着，交给下面的"合并续行"判断；
       * 但单格行占多数就说明这不是表格。 */
      rowsCells.push(cells);
    }
    const singleCells = rowsCells.filter(c => c.length < minCols).length;
    if (singleCells > Math.ceil(rowsCells.length * 0.45)) return null;

    /* 还原"被折行拆开的记录"（关键）：表格里某一格文字太长时会折成两行，
     * pdf.js 就把它拆成两条 line —— 第二条只有一个格子（实测 "…（18:0_0:0） levels"），
     * 甚至第二行带着 3 个数字格。旧代码因此按"每行列数必须 ≥2 且稳定"直接放弃，
     * 于是整张表被当成正文，输出成一堆散落的数字行（真实故障：TABLE 2）。
     *
     * 判据：所有"记录起始行"都以表格最左侧那一列开头（实测 x≈56.8），
     * 首格左边缘贴着这个位置的算新记录，其余算上一条记录的续行，
     * 续行的格子按"中心最近"并回对应列。只有当多数行都从最左侧开头时才启用，
     * 避免把"首列留空的表格"误并成一行。 */
    const left0raw = rowsCells.filter(c => c.length >= minCols).map(c => c[0][0].x0);
    const votesLeft = {};
    for (const x of left0raw) { const k = Math.round(x / 2) * 2; votesLeft[k] = (votesLeft[k] || 0) + 1; }
    let left0 = null, left0n = 0;
    for (const k of Object.keys(votesLeft)) { if (votesLeft[k] > left0n) { left0n = votesLeft[k]; left0 = Number(k); } }
    const startish = left0 == null ? 0 : rowsCells.filter(c => Math.abs(c[0][0].x0 - left0) <= 6).length;
    let rows = rowsCells;
    if (left0 != null && startish >= Math.max(2, Math.ceil(rowsCells.length * 0.4)) && startish < rowsCells.length) {
      const merged = [];
      for (const cells of rowsCells) {
        const isStart = Math.abs(cells[0][0].x0 - left0) <= 6;
        if (isStart || !merged.length) { merged.push(cells.map(c => c.slice())); continue; }
        const prev = merged[merged.length - 1];
        for (const c of cells) {
          const cmid = (c[0].x0 + c[c.length - 1].x1) / 2;
          let bestI = -1, bestD = Infinity;
          for (let i = 0; i < prev.length; i++) {
            const pc = prev[i];
            const pmid = (pc[0].x0 + pc[pc.length - 1].x1) / 2;
            const d = Math.abs(pmid - cmid);
            if (d < bestD) { bestD = d; bestI = i; }
          }
          if (bestI >= 0 && bestD <= 60) prev[bestI] = prev[bestI].concat(c);
          else prev.push(c.slice());
        }
      }
      rows = merged;
    }

    // 表格特征：大多数行都是多列，且每格文字较短（正文的"大空白"不是这样）
    const multiCount = rows.filter(c => c.length >= minCols).length;
    if (multiCount < Math.ceil(rows.length * 0.75)) return null;
    /* 统计用**合并前**的片段：折行后的单元格拼起来必然偏长
     * （实测 "GCST90277269 Phosphatidylethanolamine (18:0_0:0) levels" ≈ 58 字符），
     * 若按合并后的长度去卡"单格最长"，正常表格会被判成正文。 */
    let totalCells = 0, longCells = 0, sentenceCells = 0, maxCellLen = 0;
    for (const cells of rowsCells) {
      for (const c of cells) {
        const txt = c.map(x => x.str).join('').trim();
        totalCells++;
        if (txt.length > 22) longCells++;
        // 以句读结尾且有一定长度 → 典型"正文片段"，而不是"表格单元格"
        if (txt.length >= 12 && /[.。；;，,、：:]$/.test(txt)) sentenceCells++;
        if (txt.length > maxCellLen) maxCellLen = txt.length;
      }
    }

    /* 强表格证据：列数固定（众数 ≥3 列）且绝大多数行都是这个列数。
     * 综述类论文的表格（如 MDPI Table 1）单元格里就是长句子，会被下面
     * 的"正文防误判"全部拒掉，结果整张表碎成上百个段落、看着像"只翻译了一半"。
     * 而正文被拍平后每行通常只有 1~2 个片段，不会出现"稳定的 3 列以上"。
     * 所以只要有稳定列结构，就按表格处理，只保留行数上限兜底。 */
    let strongTable = false;
    {
      const hist = {};
      for (const cells of rowsCells) hist[cells.length] = (hist[cells.length] || 0) + 1;
      let modeK = 0, modeN = 0;
      for (const k of Object.keys(hist)) {
        const n = Number(k);
        if (n >= 3 && hist[k] > modeN) { modeN = hist[k]; modeK = n; }
      }
      strongTable = modeK >= 3 && rowsCells.length >= 8 && modeN / rowsCells.length >= 0.8;
    }

    if (!strongTable && totalCells && longCells / totalCells > 0.35) return null;

    /* ------------------------------------------------------------------
     * 正文防误判：两栏页面的文字被拍平后，极易被当成"两列的表格"。
     * 真实论文表格的格子通常是短词、数字、区间、P 值；出现下列情况
     * 基本可断定是正文：
     *   · 有"以句读结尾的长片段"（整句被当成了单元格）
     *   · 单个格子特别长（超过约 1/4 行宽的文字）
     *   · 行数过多（表格极少连续几十行，正文才会）
     * 宁可把表格当正文（少动原稿），也不要把正文当表格（整页被拆碎）。
     * ------------------------------------------------------------------ */
    if (opts.strictProse !== false && !strongTable) {
      if (totalCells && sentenceCells / totalCells > 0.20) return null;
      if (maxCellLen > (opts.maxCellChars || 56)) return null;
      if (rows.length > (opts.maxTableRows || 80)) return null;
    }

    /* 找列分界（关键）：表格里的数字/短词大多是**居中**排的，
     * 同列各行的"左边界"会随内容长短左右漂（实测一行 64、一行 72、一行 89），
     * 按左边界聚类会把 7 列裂成 15 列，网格填充率掉到 0.38 而被拒。
     * 稳定的量是"列与列之间的空档"：同一处分界在每行都出现在同一 x 附近。
     * 所以先按"空档中点"聚类求分界，再由分界切列。 */
    const bis = [];
    for (const cells of rows) {
      for (let k = 1; k < cells.length; k++) {
        const right = cells[k - 1][cells[k - 1].length - 1].x1;
        const left = cells[k][0].x0;
        if (left - right > 0) bis.push((right + left) / 2);
      }
    }
    bis.sort((a, b) => a - b);
    const bounds = [];
    const tol = Math.max(6, (opts.tol || 8));
    for (const x of bis) {
      const last = bounds[bounds.length - 1];
      if (last && Math.abs(last.mean - x) <= tol) {
        last.vals.push(x); last.mean = last.vals.reduce((a, b) => a + b, 0) / last.vals.length;
      } else bounds.push({ mean: x, vals: [x] });
    }
    /* 只保留"多数行都在这里分界"的边界，避免个别长格子造出假列 */
    const minSupport = Math.max(2, Math.round(rows.length * 0.25));
    const walls = bounds.filter(b => b.vals.length >= minSupport).map(b => b.mean);
    walls.sort((a, b) => a - b);
    const colCount = walls.length + 1;
    if (walls.length < minCols - 1) return null;
    // 列数必须 ≥ 每行平均列块数
    const avgCells = rows.reduce((a, c) => a + c.length, 0) / rows.length;
    if (avgCells < minCols) return null;

    // 真实表格的每行列块数应当稳定；正文行被大空白切开时列数会剧烈变化
    const counts = rows.map(c => c.length);
    const cMin = Math.min(...counts), cMax = Math.max(...counts);
    if (cMax - cMin > 2) return null;
    const multiRows = counts.filter(c => c >= minCols).length;
    if (multiRows < Math.max(minRows, Math.ceil(rows.length * 0.75))) return null;

    // 按"格子中心落在哪个列区间"分配单元格
    const grid = [];
    let avgAligned = 0;
    for (const cells of rows) {
      const row = new Array(colCount).fill(null);
      let aligned = 0;
      for (const c of cells) {
        const c0 = c[0].x0, c1 = c[c.length - 1].x1;
        const cxc = (c0 + c1) / 2;
        let bi = 0;
        while (bi < walls.length && cxc > walls[bi]) bi++;
        /* 中心落在分界附近不算"对齐"，但表格里的合并单元格只有一格跨几列，
         * 这里不做合并还原，退而按中心归列。 */
        if (bi < colCount) aligned++;
        if (!row[bi]) row[bi] = c; else row[bi] = row[bi].concat(c);
      }
      avgAligned += aligned / cells.length;
      grid.push(row.map(c => c ? { items: c } : null));
    }
    avgAligned /= rows.length;
    if (avgAligned < 0.8) return null;
    // 网格不应大面积空缺（否则是把正文误判为表格）
    let empty = 0;
    for (const row of grid) for (let i = 0; i < colCount; i++) if (!row[i]) empty++;
    const fillRatio = 1 - empty / (grid.length * colCount);
    if (fillRatio < 0.55) return null;

    return { colCount, grid, rowCount: rows.length, quality: avgAligned, fillRatio, walls };
  }

  /* ---------------------------------------------------------------- 分栏阅读顺序
   *
   * 真实故障（2026-12，用户的 8 页 PDF）：第 1 页顶部是通栏标题 + 通栏摘要，
   * 下面才是左右双栏。findColumnCorridor 要求走廊贯穿整页，通栏行把它挡掉了，
   * 于是 analyzePage 退回"整页单栏"，行按 y 排序 → 左右栏逐行交替：
   *   y=489 右栏「frequencies ranging from 1 in 28 ...」
   *   y=514 左栏「Cystic fibrosis (CF) remains one of the most common」
   *   y=514 右栏「brane conductance regulator (CFTR) gene, which encodes」
   * 读起来就是"左半句→右半句→左半句"，句子还被切在词中间。
   *
   * 解法：按"通栏行"把页面切成若干横带，每个带内部先读完左栏再读右栏。
   * 通栏行（标题/摘要/横跨的图表说明）天然就是带的分界。
   * ---------------------------------------------------------------- */

  /* 行对象在两条链路上字段名不同：
   *   analyzePage 这边是 groupLines 产出的 {x0,x1,y0,y1,cy}
   *   原位替换那边是 IR 行 {x,x1,y}
   * 统一用访问器取值，否则按行分栏会因为读不到 x/y 而永远返回 null。 */
  function gx(l) { return (l.x != null) ? l.x : l.x0; }
  function gy(l) { return (l.y != null) ? l.y : ((l.y0 != null) ? l.y0 : l.cy); }

  /* PDF 用户空间 y 轴向上（y 越大越靠上），"从上到下"就是 y 递减。
   * 旧代码一律用 a.y-b.y 排序（自下而上），会导致整页上下颠倒。 */
  function byTop(a, b) {
    return (gy(b) - gy(a)) || (gx(a) - gx(b));
  }

  /** 找页面中部"几乎没有行横跨"的竖直走廊。返回 [x0,x1] 或 null。
   *
   * 只统计"不宽"的行（<= 62% 内容宽）：通栏的标题/摘要/图表说明本来就会横跨走廊，
   * 把它们算进来走廊永远被覆盖 —— 这正是"顶部通栏 + 下方双栏"的期刊版式
   * 一直找不到走廊、退回整页单栏的原因。
   * 允许极少数行（作者行、图注）横跨走廊，否则一条长行就能否决整条走廊。 */
  function findGutterByCoverage(lines, contentW) {
    const arr = (lines || []).filter(l => l && gx(l) != null && l.x1 != null && l.x1 > gx(l) + 1);
    if (arr.length < 10) return null;
    let minX = Infinity, maxX = -Infinity;
    for (const l of arr) {
      const x = gx(l);
      if (x < minX) minX = x;
      if (l.x1 > maxX) maxX = l.x1;
    }
    const W = (contentW && contentW > 40) ? contentW : (maxX - minX);
    if (!(W > 60)) return null;
    const short = arr.filter(l => (l.x1 - gx(l)) <= W * 0.62);
    if (short.length < 10) return null;

    const bin = 2;
    const n = Math.ceil(W / bin) + 1;
    const cover = new Array(n).fill(0);
    for (const l of short) {
      const i0 = Math.max(0, Math.floor((gx(l) - minX) / bin));
      const i1 = Math.min(n - 1, Math.ceil((l.x1 - minX) / bin));
      for (let i = i0; i <= i1; i++) cover[i]++;
    }
    const tol = Math.max(1, Math.floor(short.length * 0.06));
    const lo = Math.floor(n * 0.2), hi = Math.ceil(n * 0.8);
    const center = minX + W / 2;

    const cands = [];
    let runStart = -1;
    for (let i = lo; i <= hi; i++) {
      if (cover[i] <= tol) { if (runStart < 0) runStart = i; continue; }
      if (runStart >= 0) { cands.push([runStart, i]); runStart = -1; }
    }
    if (runStart >= 0) cands.push([runStart, hi]);

    let best = null;
    for (const c of cands) {
      const x0 = minX + c[0] * bin, x1 = minX + c[1] * bin;
      const w = x1 - x0;
      if (w < 6) continue;
      const leftN = short.filter(l => l.x1 <= x0 + 1).length;
      const rightN = short.filter(l => gx(l) >= x1 - 1).length;
      if (leftN < 6 || rightN < 6) continue;
      const mid = (x0 + x1) / 2;
      const dist = Math.abs(mid - center);
      if (dist > W * 0.3) continue;
      if (!best || dist < best.dist - 0.5 || (Math.abs(dist - best.dist) <= 0.5 && w > best.w)) {
        best = { x0: x0, x1: x1, w: w, dist: dist };
      }
    }
    if (!best) return null;
    return [best.x0, best.x1];
  }

  /**
   * 把行按"通栏行"切成横带，带内分左右栏。
   * 返回 { gutter: [x0,x1], bands: [{ kind:'span'|'cols', lines:[], left:[], right:[] }] }
   * 不满足"确实存在双栏"的条件时返回 null（调用方保持原逻辑）。
   */
  function columnBands(lines, contentW, opts) {
    /* y 轴方向：真实 pdf.js 的 TextItem 没有 pageHeight 字段，transform[5] 就是
     * PDF 用户空间坐标（y 轴向上，数值越大越靠上）；而 test/samples 里那些
     * "合成向量"带了 pageHeight，makeItem 会换算成 y 轴向下。两种数据同时存在，
     * 所以用 opts.yUp === false 显式声明"这份数据 y 向下"，内部统一翻成 y 向上
     * 再按 y 递减排序，否则整页顺序会上下颠倒。 */
    const yUp = !(opts && opts.yUp === false);
    let maxY = -Infinity;
    for (const l of (lines || [])) { const v = gy(l); if (v > maxY) maxY = v; }
    const arr = (lines || [])
      .filter(l => l && gx(l) != null && l.x1 != null && gx(l) != null)
      .map(l => ({ ref: l, x: gx(l), x1: l.x1, y: yUp ? gy(l) : (maxY - gy(l)), size: l.size }))
      .filter(l => l.x1 > l.x + 1)
      .sort(byTop);
    if (arr.length < 8) return null;
    let gutter = findGutterByCoverage(arr, contentW);
    if (!gutter) {
      /* 行级走廊找不到时退一步用**片段级**走廊（pageColumnGutter）。
       * 期刊版式的栏间距常只有 13~14pt，而且大量行被 groupLines 并成整页宽的
       * 融合行，"短行"样本太少，行级统计会失效；片段级统计稳定得多。
       * 这条兜底让"上部双栏正文 + 下部通栏表格"的整页能一次分带完成，
       * 表格也就不会在后续步骤里被拆成一格一格的碎片。 */
      const mid = pageColumnGutter(arr.map(e => e.ref), contentW);
      if (mid != null) gutter = [mid - 1, mid + 1];
    }
    if (typeof process !== 'undefined' && process.env.CBDBG) {
      console.warn('CBDBG n=' + arr.length + ' cw=' + Math.round(contentW) + ' gutter=' + JSON.stringify(gutter));
    }
    if (!gutter) return null;
    const g0 = gutter[0], g1 = gutter[1];

    /* 跨栏拼接行：groupLines 按基线成行，同一高度上的左栏行与右栏行会被并成
     * 一整行（参考文献页尤其明显）。这类行在走廊区间里没有任何 item 真正压着，
     * 只有一段空档；真正的通栏行（标题/摘要）一定有 item 连续压过走廊。
     * 所以按 item 归属把它拆回左右两栏，而不是当成通栏分隔带。 */
    const gmid = (g0 + g1) / 2;
    /* 大字号行（通栏标题）不按栏缝拆：26pt 标题的字距本来就大，
     * 拆开后变成 "IVF versus " / "ICSI" / " in patients without" 三个标题块。 */
    const szAll = arr.map(function (e) { return e.size || 10; }).sort(function (a, b) { return a - b; });
    const medLineSize = szAll.length ? szAll[Math.floor(szAll.length / 2)] : 10;
    const stitches = (e) => {
      if ((e.size || 10) > medLineSize * 1.5) return null;
      if (!(e.x < g0 - 1 && e.x1 > g1 + 1)) return null;
      const line = e.ref;
      const items = (line && line.items) || [];
      if (!items.length) return null;
      const touches = items.some(it => it && it.x0 != null && it.x1 != null && it.x0 < g1 && it.x1 > g0);
      if (touches) return null;
      const Ls = items.filter(it => it && it.x1 != null && it.x1 <= gmid + 0.5);
      const Rs = items.filter(it => it && it.x0 != null && it.x0 >= gmid - 0.5);
      if (!Ls.length || !Rs.length) return null;
      const piece = (picks) => {
        const px0 = Math.min.apply(null, picks.map(i => i.x0));
        const px1 = Math.max.apply(null, picks.map(i => i.x1));
        const ref = {
          items: picks, x0: px0, x1: px1, size: e.size,
          y0: (line.y0 != null ? line.y0 : e.y), y1: (line.y1 != null ? line.y1 : e.y),
          cy: (line.cy != null ? line.cy : e.y), gaps: []
        };
        return { ref: ref, x: px0, x1: px1, y: e.y, size: e.size };
      };
      return [piece(Ls), piece(Rs)];
    };
    const arr2 = [];
    for (const e of arr) {
      const sp = stitches(e);
      if (sp) { arr2.push(sp[0]); arr2.push(sp[1]); } else arr2.push(e);
    }

    const bands = [];
    let cur = null;
    let cols = null;
    const flushCols = () => {
      if (!cols) return;
      const band = { kind: 'cols', left: cols.left, right: cols.right };
      if (band.left.length && band.right.length) bands.push(band);
      else {
        /* 只有一侧内容 → 这一带退回普通行带（保持原顺序，避免丢内容）。
         * 若它紧跟在一条通栏带之后（垂直间距 < 3 行高），就直接并进那条带，
         * 不要另起一带：表格里"只剩半截的行"就是这种形态，单独成带会把一张表
         * 拆成十几段（真实故障：TABLE 2 变成 17 段碎片）。 */
        const all = band.left.concat(band.right).sort(byTop);
        const last = cur && cur.lines.length ? cur.lines[cur.lines.length - 1] : null;
        const top = all.length ? all[all.length - 1] : null;
        const gap = (last && top && last.y != null && top.y != null) ? Math.abs(last.y - top.y) : Infinity;
        const size = (top && top.size) || (last && last.size) || 10;
        if (cur && gap <= size * 3.2) {
          for (const l of all) cur.lines.push(l);
        } else {
          if (cur) flushSpan();
          if (all.length) cur = { kind: 'span', lines: all };
        }
      }
      cols = null;
    };
    const flushSpan = () => {
      if (cur && cur.lines.length) bands.push(cur);
      cur = null;
    };

    /* 表格区的 y 范围：一张表里"只剩半截的行"（折行单元格、分组表头第二行）
     * 横向不跨走廊、单元格也不足 3 个，按几何会被判成左/右栏行，把一张表
     * 拆成十几段（真实故障：Frontiers TABLE 2 变成 17 段碎片）。
     * 所以先用"多格行"的 y 范围圈出表格区，区间内的行一律当通栏行。
     * 上下各放 15pt，把紧贴表格的表题/表注一起圈进来。 */
    const tableYs = [];
    for (const e of arr2) if (countCells(e.ref, 20) >= 3 && e.y != null) tableYs.push(e.y);
    let tLo = null, tHi = null;
    if (tableYs.length >= 4) {
      tLo = Math.min.apply(null, tableYs) - 15;
      tHi = Math.max.apply(null, tableYs) + 15;
    }

    let prevTable = false;
    let prevY = null;
    for (const l of arr2) {
      const spans = (l.x < g0 - 1) && (l.x1 > g1 + 1);
      const left = (l.x1 <= g0 + 1);
      const right = (l.x >= g1 - 1);
      /* 表格行（被 ≥20pt 空档分成 ≥3 格）当成"通栏"处理，不要按左右栏归属：
       * 表格的单元格本来就分布在栏缝两侧，按左右分会把一张表拆成两大段文字
       * （真实故障：Frontiers 论文第 6 页 TABLE 2 变成两栏文字）。
       *
       * 表格里"折行的单元格"（如分组表头的第二行 "horizontal pleiotropy"、
       * 只剩半截的行）往往只占栏缝某一侧、单元格也不足 3 个，按几何会被判成
       * 左栏或右栏行，从而把一张表打断成十几段。所以只要上一行还是表格行、
       * 这一行紧跟着（垂直间距 < 3 行高）且横向落在表格范围内，就继续算表格行。 */
      const cellCount = countCells(l.ref, 20);
      const inZone = (tLo != null && l.y != null && l.y >= tLo && l.y <= tHi);
      const tableRow = cellCount >= 3 || inZone;
      prevTable = tableRow;
      if (spans || tableRow || (!left && !right)) {
        /* 通栏行（或横跨走廊的行）：自己成一带，并作为分界 */
        flushCols();
        if (!cur) cur = { kind: 'span', lines: [] };
        cur.lines.push(l);
        continue;
      }
      flushSpan();
      if (!cols) cols = { left: [], right: [] };
      if (left) cols.left.push(l); else cols.right.push(l);
    }
    flushCols(); flushSpan();

    /* 验收：至少一个带是"两侧都有实质内容"的双栏带 */
    /* 对称性门槛（比绝对宽度可靠）：真正的双栏左右差不多宽（实测 238/239 ≈ 1.0），
     * 而 MDPI 那种"窄左边注 + 宽正文"的边注栏只有正文的约 0.3 —— 那种版式必须
     * 留给 splitMarginalByWidth 还原成窄栏，否则 Word 里栏宽比例会错。 */
    const sideW = (ls) => ls.length ? (Math.max.apply(null, ls.map(l => l.x1)) - Math.min.apply(null, ls.map(l => l.x))) : 0;
    const okBand = bands.some(b => b.kind === 'cols' &&
      b.left.length >= 4 && b.right.length >= 4 &&
      Math.min(b.left.length, b.right.length) / (b.left.length + b.right.length) >= 0.2 &&
      Math.min(sideW(b.left), sideW(b.right)) / Math.max(1, Math.max(sideW(b.left), sideW(b.right))) >= 0.55);
    if (!okBand) return null;
    return { gutter: gutter, bands: bands };
  }

  /** 按"带 → 先左栏后右栏"的顺序重排页面所有行。找不到双栏时按 y 排序。 */
  function orderByColumns(lines, contentW, opts) {
    const arr = (lines || []).slice();
    const cb = columnBands(arr, contentW, opts);
    if (!cb) return arr.sort(byTop);
    const out = [];
    for (const band of cb.bands) {
      if (band.kind === 'span') {
        band.lines.slice().sort(byTop).forEach(l => out.push(l.ref));
      } else {
        band.left.slice().sort(byTop).forEach(l => out.push(l.ref));
        band.right.slice().sort(byTop).forEach(l => out.push(l.ref));
      }
    }
    return out;
  }

  /* ---------------------------------------------------------------- 导出 */

  return {
    EPS, width, height, centerX, centerY, unionBox, overlap1d, crossingCount,
    groupLines, lineMaxGap, lineGaps, findVerticalGutters, findColumnCorridor, splitMarginalColumn, splitMarginalByWidth, splitWideGapLines, percentile,
    findGutterByCoverage, columnBands, orderByColumns,
    analyzePage, analyzeLines, mkLineRegion, robustSpan, pageBodyLeft, pageColumnStart, pageColumnGutter, regionize, orderRegionsByFlow,
    detectTable
  };
});
