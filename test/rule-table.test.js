/* 表格线（横线）通道测试
 * 背景：MDPI / Elsevier 的三线表只有横线，单元格里是整句长文本，
 * detectTable 的空档启发式会把一张表拆成上百段文字（用户看到的就是"只翻译了一半"）。
 * 这里直接验证 tablesFromRules 的分组、行带、列聚类与两种典型翻车场景。
 */
'use strict';
const path = require('path');

module.exports = function (t) {
  const pdf = require(path.join(__dirname, '..', 'src', 'pdf-extract.js'));
  const tablesFromRules = pdf.__tablesFromRules;
  const cellTextOf = pdf.__cellTextOf;

  t.eq(typeof tablesFromRules, 'function', '导出了 tablesFromRules 供测试');
  t.eq(typeof cellTextOf, 'function', '导出了 cellTextOf 供测试');

  /* 造一页：yUp=true（PDF 用户空间，y 越大越靠上） */
  function page(rules, items, opt) {
    return {
      yUp: true, width: 595, height: 842, bodySize: 10,
      rulesH: rules, items: items, ...(opt || {})
    };
  }
  /* 一条文字项 */
  function it(str, x0, y0, size) {
    return { str, size: size || 9, font: 'F1', x0, x1: x0 + str.length * 4.2, y0, y1: y0 + (size || 9) };
  }
  /* 一行表格（cols 个单元格，各自 x 起点） */
  function row(cells, y) {
    const out = [];
    cells.forEach((c, i) => {
      if (!c) return;
      out.push(it(c, 40 + i * 87, y));
    });
    return out;
  }

  /* --- 1. 最基本：4 条横线 + 3 行 3 列 --- */
  {
    const rules = [
      { y: 700, x0: 36, x1: 559 },
      { y: 660, x0: 36, x1: 559 },
      { y: 620, x0: 36, x1: 559 },
      { y: 580, x0: 36, x1: 559 }
    ];
    const items = [].concat(
      row(['A1', 'B1', 'C1'], 680),
      row(['A2', 'B2', 'C2'], 640),
      row(['A3', 'B3', 'C3'], 600)
    );
    const ts = tablesFromRules(page(rules, items));
    t.ok(ts && ts.length === 1, '3 行 3 列：识别出 1 张表');
    t.eq(ts && ts[0].colCount, 3, '列数=3');
    t.eq(ts && ts[0].grid.length, 3, '行数=3');
    t.eq(ts && ts[0].grid[0][0].items[0].str, 'A1', '第一行第一格是 A1（自上而下，不是自下而上）');
    t.eq(ts && ts[0].grid[2][2].items[0].str, 'C3', '最后一行最后一格是 C3');
  }

  /* --- 2. 表头必须在第一行（yUp 下曾经被反转） --- */
  {
    const rules = [720, 690, 650, 610].map(y => ({ y, x0: 36, x1: 559 }));
    const items = [].concat(
      row(['Study', 'Design', 'Findings'], 705),
      row(['X et al', 'RCT', 'Positive'], 670),
      row(['Y et al', 'Cohort', 'Null'], 630)
    );
    const ts = tablesFromRules(page(rules, items));
    t.eq(ts && ts[0].grid[0][0].items[0].str, 'Study', '表头在第一行');
    t.eq(ts && ts[0].grid[1][0].items[0].str, 'X et al', '第二行是第一条数据');
  }

  /* --- 3. 两条线之间夹着整段正文：不能把正文吞进单元格 --- */
  {
    const rules = [
      { y: 700, x0: 36, x1: 559 },
      { y: 660, x0: 36, x1: 559 },
      { y: 200, x0: 36, x1: 559 },  /* 与上一条相距 460pt，中间是正文 */
      { y: 160, x0: 36, x1: 559 }
    ];
    const prose = [];
    for (let i = 0; i < 8; i++) prose.push(it('正文一行文字', 40, 620 - i * 12));
    const items = [].concat(row(['A1', 'B1', 'C1'], 680), prose, row(['A2', 'B2', 'C2'], 180));
    const ts = tablesFromRules(page(rules, items));
    /* 中间隔着正文，按两次表格处理（各 1 行）是可接受的；关键是正文不能被吞 */
    t.ok(ts && ts.length >= 1, '夹着正文时仍能识别出表格');
    const all = JSON.stringify(ts);
    t.ok(all.indexOf('正文一行文字') === -1, '正文没有被塞进表格单元格');
    const rowsTotal = (ts || []).reduce((n, x) => n + x.grid.length, 0);
    t.eq(rowsTotal, 2, '两行真表格行都保留');
  }

  /* --- 4. 一张表被切成两张（中间断了 3 行远） --- */
  {
    const rules = [];
    [700, 670, 640, 610, 580, 550].forEach(y => rules.push({ y, x0: 36, x1: 559 }));
    const items = [].concat(
      row(['H1', 'H2', 'H3'], 685),
      row(['a', 'b', 'c'], 655),
      row(['d', 'e', 'f'], 625),
      row(['g', 'h', 'i'], 595),
      row(['j', 'k', 'l'], 565)
    );
    const ts = tablesFromRules(page(rules, items));
    t.ok(ts && ts.length === 1, '行高 30pt 的连续表仍是 1 张');
    t.eq(ts && ts[0].grid.length, 5, '5 行都在同一张表里');
  }

  /* --- 5. 行高很大（折叠单元格 8 行字）也不能被切开 --- */
  {
    const rules = [];
    let y = 720;
    const ys = [];
    for (let i = 0; i < 4; i++) { ys.push(y); y -= 150; }  /* 150pt 高的一行 */
    ys.push(y);
    ys.forEach(v => rules.push({ y: v, x0: 36, x1: 559 }));
    const items = [];
    ys.slice(0, -1).forEach((top, idx) => {
      const mid = top - 20;
      ['A', 'B', 'C', 'D'].forEach((s, i) => items.push(it(s + (idx + 1), 40 + i * 87, mid)));
    });
    const ts = tablesFromRules(page(rules, items));
    t.ok(ts && ts.length === 1, '150pt 高的行不会被拆成多张表');
    t.eq(ts && ts[0].grid.length, 4, '4 行都在');
  }

  /* --- 6. 只有 1~2 个单元格的"行带"（正文行）被丢弃 --- */
  {
    const rules = [
      { y: 700, x0: 36, x1: 559 },
      { y: 660, x0: 36, x1: 559 },
      { y: 620, x0: 36, x1: 559 },
      { y: 580, x0: 36, x1: 559 }
    ];
    const items = [].concat(
      row(['A1', 'B1', 'C1'], 680),
      [it('单独一段正文', 40, 640)]
    );
    const ts = tablesFromRules(page(rules, items));
    t.ok(ts && ts.length === 1, '单格行带被丢弃，不额外造表');
    t.eq(ts && ts[0].grid.length, 1, '只剩 1 行真表格行');
  }

  /* --- 7. 横线跨度太窄（可能是下划线/分隔线）不当作表格 --- */
  {
    const rules = [700, 660, 620].map(y => ({ y, x0: 400, x1: 470 }));
    const items = [].concat(row(['A1', 'B1', 'C1'], 680), row(['A2', 'B2', 'C2'], 640));
    const ts = tablesFromRules(page(rules, items));
    t.eq(ts, null, '窄横线不生成表格');
  }

  /* --- 8. 少于 3 列的行带不当作表格（两栏正文） --- */
  {
    const rules = [700, 660, 620].map(y => ({ y, x0: 36, x1: 559 }));
    const items = [].concat(
      [it('左栏文字', 40, 680), it('右栏文字', 320, 680)],
      [it('左栏文字2', 40, 640), it('右栏文字2', 320, 640)]
    );
    const ts = tablesFromRules(page(rules, items));
    t.eq(ts, null, '两栏正文（2 个单元格）不被认成表格');
  }

  /* --- 9. 单元格文字按行拼（折行不拆句） --- */
  {
    const items = [
      it('第一行', 100, 700), it('接着', 130, 700),
      it('第二行', 100, 688)
    ];
    const txt = cellTextOf(items, true);
    t.eq(txt, '第一行接着 第二行', '同一格内：行内拼接、行间按 yUp 自上而下');
  }

  /* --- 10. 同一页两张表（中间隔着正文） --- */
  {
    const rules = [];
    [760, 730, 700].forEach(y => rules.push({ y, x0: 36, x1: 559 }));
    [300, 270, 240].forEach(y => rules.push({ y, x0: 36, x1: 559 }));
    const items = [].concat(
      row(['T1H1', 'T1H2', 'T1H3'], 745), row(['t1a', 't1b', 't1c'], 715),
      [it('中间正文', 40, 500)],
      row(['T2H1', 'T2H2', 'T2H3'], 285), row(['t2a', 't2b', 't2c'], 255)
    );
    const ts = tablesFromRules(page(rules, items));
    t.ok(ts && ts.length === 2, '一张页面上的两张表分别识别');
    t.eq(ts && ts[0].grid[0][0].items[0].str, 'T1H1', '第一张表在前');
    t.eq(ts && ts[1].grid[0][0].items[0].str, 'T2H1', '第二张表在后');
  }
};

/* SUITE_AS_SCRIPT：既能被 require（传入 t），也能直接 node 运行（自带汇总行） */
if (require.main === module) {
  let pass = 0, fail = 0;
  const t = {
    ok(v, msg) { if (v) { pass++; } else { fail++; console.log('  \u2717 ' + msg); } },
    eq(a, b, msg) { this.ok(a === b, msg + '（期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a) + '）'); }
  };
  module.exports(t);
  console.log('\n====================================================');
  console.log('结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  console.log('====================================================');
  process.exit(fail ? 1 : 0);
}
