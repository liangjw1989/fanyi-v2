/* marker-clean.test.js — 分段标记绝不能漏进译文正文
 *
 * 真实故障（v2.8.2，用户第一次拿到 65% 中文的 Word 时）：
 *   腾讯云额度用完 → 自动切到 DeepSeek → DeepSeek 把 `⟦1⟧` 原样写回
 *   → 逐段兜底那条路直接把整段响应当译文 → Word 里每个段落开头都是「⟦1⟧」。
 *   百度会丢弃标记，所以百度引擎下这个 bug 不显形。
 *
 * 这里既锁住清理函数本身，也锁住"整条 translateIR 流水线"的产出不含标记。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  →  ' + extra : '')); }
}
function eq(name, got, want) {
  ok(name, got === want, 'got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want));
}

/* ---------------- 载入模块（浏览器 UMD，Node 里给最小沙箱） ---------------- */
function makeSandbox() {
  const sb = {
    console, Math, Object, Array, String, Number, Map, Set, Uint8Array, DataView, ArrayBuffer,
    Error, JSON, isFinite, parseInt, parseFloat, atob, btoa, setTimeout, clearTimeout, Promise, Date,
    RegExp, TextEncoder, TextDecoder,
    document: { createElement: () => ({ style: {}, textContent: '', innerHTML: '' }), getElementById: () => null },
    localStorage: (() => {
      const m = new Map();
      return {
        getItem: k => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => m.set(k, String(v)),
        removeItem: k => m.delete(k),
        clear: () => m.clear(),
        key: i => Array.from(m.keys())[i] || null,
        get length() { return m.size; }
      };
    })()
  };
  sb.globalThis = sb; sb.window = sb; sb.self = sb;
  return sb;
}

function loadModules(sb, names) {
  const ctx = vm.createContext(sb);
  for (const f of names) vm.runInContext(fs.readFileSync(path.join(SRC, f), 'utf8'), ctx, { filename: f });
  return ctx;
}

const MODS = ['core.js', 'glossary.js', 'tm.js', 'translate.js'];

/* ---------------- 1) 清理函数本身 ---------------- */
console.log('\n[1] stripSegMarkers');
{
  const sb = makeSandbox(); loadModules(sb, MODS);
  const strip = sb.LingyiTranslate.stripSegMarkers;

  eq('剥掉开头的 ⟦1⟧', strip('⟦1⟧水平仍处于正常范围内'), '水平仍处于正常范围内');
  eq('剥掉首尾成对的标记', strip('⟦1⟧\n关键词 囊性纤维化\n⟦1⟧'), '\n关键词 囊性纤维化\n');
  eq('剥掉句子中间的 ⟦2⟧', strip('是最常见的⟦2⟧之一'), '是最常见的之一');
  eq('剥掉闭合形态 ⟧1⟧', strip('正文⟧1⟧'), '正文');
  eq('容忍标记里的空格', strip('⟦ 3 ⟧正文'), '正文');
  eq('没有标记时原样返回', strip('纯正文'), '纯正文');
  eq('null 安全', strip(null), null);

  /* 占位符必须留着 —— 它们靠 glossary.restore 还原 */
  eq('保留术语占位符 ⟦T1⟧', strip('⟦1⟧精子⟦T1⟧活力⟦P0⟧⟦1⟧'), '精子⟦T1⟧活力⟦P0⟧');
  ok('保留 ⟦P0⟧ 不受影响', strip('剂量 ⟦P0⟧ 5 mg').indexOf('⟦P0⟧') > 0);
}

/* ---------------- 2) mock fetch 工具 ---------------- */
function makeFetch(replies) {
  const calls = [];
  return {
    calls: calls,
    fetchImpl: async function (url, init) {
      const body = JSON.parse(init.body);
      calls.push({ engine: body.engine, text: body.text });
      const r = replies(body, calls.length);
      return { status: r.status || 200, text: async () => JSON.stringify(r.json) };
    }
  };
}

/* 模拟 DeepSeek：**保留所有 ##Vn## 包装标记**，只把英文正文换成中文。
 * （百度会丢弃标记，所以百度引擎下"标记泄漏"这个 bug 不显形 —— 这正是它
 *   上线好几天没被发现的原因。） */
function cnReply(body) {
  return {
    code: 0,
    result: String(body.text).replace(/[A-Za-z][A-Za-z'’,.:-]*/g, '中文')
  };
}

/* ---------------- 3) 整条流水线：逐段兜底路径（DeepSeek 型） ---------------- */
console.log('\n[2] translateIR（逐段兜底 + 引擎保留标记）');
(async () => {
  {
    const sb = makeSandbox(); loadModules(sb, MODS);
    const core = sb.LingyiCore, tr = sb.LingyiTranslate;

    const ir = {
      blocks: [
        { id: 'p0', type: 'paragraph', runs: [{ t: 'Male infertility is common.' }] },
        { id: 'p1', type: 'paragraph', runs: [{ t: 'Sperm count has declined.' }] },
        { id: 'p2', type: 'paragraph', runs: [{ t: 'CFTR mutations cause CBAVD.' }] }
      ]
    };
    /* 第一次批量请求故意"丢标记"（返回空），强制走逐段兜底 */
    const f = makeFetch(function (body, n) {
      const hasBatch = String(body.text).indexOf('##V0##') === 0 &&
                       String(body.text).split(/##V\d+##/).length > 3;
      if (hasBatch && n <= 2) return { status: 200, json: { code: 0, result: '丢了标记的瞎翻' } };
      return { status: 200, json: cnReply(body) };
    });

    await tr.translateIR(ir, {
      apiUrl: 'http://mock', engine: 'deepseek', target: 'zh-CN',
      fetchImpl: f.fetchImpl, useTM: false, protectSymbols: true,
      retries: 0, batchLossLimit: 1, delay: 0
    });

    const texts = ir.blocks.map(b => core.runsToText(b.runs));
    const leaked = texts.filter(t => /[\u27e6\u27e7]/.test(t));
    ok('译文里没有 ⟦ ⟧ 残留', leaked.length === 0, JSON.stringify(leaked.slice(0, 3)));
    ok('确实翻出了中文（不是静默保留原文）', texts.every(t => /[\u4e00-\u9fff]/.test(t)), JSON.stringify(texts));
  }

  /* ---------------- 4) 批量路径：标记被挪位置也不能漏 ---------------- */
  console.log('\n[3] translateIR（批量 + 标记夹在译句里）');
  {
    const sb = makeSandbox(); loadModules(sb, MODS);
    const core = sb.LingyiCore, tr = sb.LingyiTranslate;
    const ir = {
      blocks: [
        { id: 'p0', type: 'paragraph', runs: [{ t: 'Alpha one.' }] },
        { id: 'p1', type: 'paragraph', runs: [{ t: 'Beta two.' }] }
      ]
    };
    /* 把标记数凑够，但把 ⟦1⟧ 塞进第一段的正文中间 */
    const f = makeFetch(function (body) {
      const out = String(body.text).replace(/##V0##[\s\S]*?##V0##/, '##V0##中文##V1####V0##');
      return { status: 200, json: { code: 0, result: out } };
    });
    await tr.translateIR(ir, {
      apiUrl: 'http://mock', engine: 'deepseek', target: 'zh-CN',
      fetchImpl: f.fetchImpl, useTM: false, protectSymbols: true, retries: 1, delay: 0
    });
    const texts = ir.blocks.map(b => core.runsToText(b.runs));
    ok('批量路径也不漏标记', texts.every(t => !/[\u27e6\u27e7]/.test(t)), JSON.stringify(texts));
  }

  /* ---------------- 5) 真源检查：app 里没有第二条写正文的路径 ---------------- */
  console.log('\n[4] 源码护栏');
  {
    const src = fs.readFileSync(path.join(SRC, 'translate.js'), 'utf8');
    ok('translateOneByOne 的产出经过 stripSegMarkers', /out\.push\(text == null \? null : stripSegMarkers\(text\)\)/.test(src));
    ok('批量切片经过 stripSegMarkers', /const cleaned = parsed\.map\(x => \(x == null \? x : stripSegMarkers\(x\)\)\)/.test(src));
    ok('导出 stripSegMarkers 供复用', /stripSegMarkers,/.test(src));
  }

  /* ---------------- 5) 残留占位符兜底：不把 ⟦P12⟧ 留在正文里 ---------------- */
  console.log('\n[5] 残留占位符兜底（cleanLeftovers）');
  {
    const sb5 = makeSandbox(); loadModules(sb5, MODS);
    const tr = sb5.LingyiTranslate;
    const unit = { items: [{ ph: '\u27e6P0\u27e7', text: '8-' }] };
    const r1 = tr.cleanLeftovers('IVS\u27e6P12\u27e7T 多态性', unit);
    ok('本段没有的编号（P12）直接删掉，不留 ⟦⟧ 垃圾', !/[\u27e6\u27e7]/.test(r1.text) && r1.text.indexOf('P12') < 0);
    ok('统计清理了几个占位符', r1.hits === 1);
    const r2 = tr.cleanLeftovers('IVS\u27e6P0\u27e7T 多态性', unit);
    ok('本段有的编号按原文还原', r2.text === 'IVS8-T 多态性');
    const r3 = tr.cleanLeftovers('前提##P0##结论', unit);
    ok('##P0## 形式也能还原', r3.text === '前提8-结论');
    const r4 = tr.cleanLeftovers('甲乙\u27e7丙', { items: [] });
    ok('孤立的右括号也清掉', r4.text === '甲乙丙');
    ok('null 原样返回', tr.cleanLeftovers(null, unit).text === null);
    const src = fs.readFileSync(path.join(SRC, 'translate.js'), 'utf8');
    ok('回写前调用 cleanLeftovers', /const cleaned = cleanLeftovers\(text, u\);/.test(src));
    ok('统计透出 stat.leftoverPlaceholders', /stat\.leftoverPlaceholders/.test(src));
    ok('导出 cleanLeftovers 供复用', /cleanLeftovers,/.test(src));
  }

  /* ---------------- 6) 参考文献整段跳过：不把引文翻成中英夹生 ---------------- */
  console.log('\n[6] 参考文献整段跳过（skipRefs）');
  {
    const sb6 = makeSandbox(); loadModules(sb6, MODS);
    const core6 = sb6.LingyiCore, tr6 = sb6.LingyiTranslate;
    const mk = (id, text) => ({ id: id, type: 'paragraph', runs: [{ t: text }] });
    const ir = {
      blocks: [
        mk('p0', 'Male infertility is common.'),
        { id: 'h0', type: 'heading', runs: [{ t: 'References' }] },
        mk('p1', 'Asian J Androl. 2023;25(1):58-65.'),
        mk('p2', 'Hum Reprod. 2021;36(3):551-9.')
      ]
    };
    const ids = tr6.collectReferenceBlocks(ir);
    ok('从 References 标题起整段标记', ids.has('h0') && ids.has('p1') && ids.has('p2') && !ids.has('p0'));
    ok('认得带编号的 "7. References"', tr6.collectReferenceBlocks({ blocks: [mk('a', 'Body.'), mk('b', '7. References'), mk('c', 'x')] }).has('c'));
    ok('认得中文 "参考文献"', tr6.collectReferenceBlocks({ blocks: [mk('a', 'Body.'), mk('b', '参考文献'), mk('c', 'x')] }).has('c'));

    const f = makeFetch(function (body) { return { status: 200, json: cnReply(body) }; });
    const st = await tr6.translateIR(ir, {
      apiUrl: 'http://mock', engine: 'deepseek', target: 'zh-CN',
      fetchImpl: f.fetchImpl, useTM: false, protectSymbols: false, retries: 0, delay: 0
    });
    ok('正文照常翻成中文', /[\u4e00-\u9fff]/.test(core6.runsToText(ir.blocks[0].runs)));
    ok('参考文献保持英文原样', core6.runsToText(ir.blocks[2].runs) === 'Asian J Androl. 2023;25(1):58-65.', core6.runsToText(ir.blocks[2].runs));
    ok('统计里报出跳过段数', st.skippedRefs === 3, 'skippedRefs=' + st.skippedRefs);
    ok('跳过的段落不发给引擎', f.calls.map(c => String(c.text)).join(' ').indexOf('J Androl') < 0);

    const ir2 = { blocks: ir.blocks.map(b => ({ id: b.id, type: b.type, runs: b.runs.map(r => ({ t: r.t })) })) };
    const f2 = makeFetch(function (body) { return { status: 200, json: cnReply(body) }; });
    const st2 = await tr6.translateIR(ir2, {
      apiUrl: 'http://mock', engine: 'deepseek', target: 'zh-CN',
      fetchImpl: f2.fetchImpl, useTM: false, protectSymbols: false, retries: 0, delay: 0, skipRefs: false
    });
    ok('skipRefs:false 时参考文献也翻', st2.skippedRefs === 0 && f2.calls.map(c => String(c.text)).join(' ').indexOf('J Androl') >= 0);
  }

  /* -------- 7) 模型"没翻译、只回了句话"时必须保留原文（looksMeta） -------- */
  console.log('\n[7] 模型自述/指令不得写进正文（looksMeta）');
  {
    const sb7 = makeSandbox(); loadModules(sb7, MODS);
    const tr7 = sb7.LingyiTranslate;
    ok('导出 looksMeta', typeof tr7.looksMeta === 'function');
    if (typeof tr7.looksMeta === 'function') {
      ok('认出"请提供需要翻译的文献片段…"',
        tr7.looksMeta('请提供需要翻译的文献片段（含 ##V 数字 ## 标记与占位符），我会按照格式输出译文。'));
      ok('认出"Please provide the text"', tr7.looksMeta('Please provide the text to translate.'));
      ok('认出"我需要原文片段"', tr7.looksMeta('我需要原文片段才能继续。'));
      ok('正常译文不误判', !tr7.looksMeta('男性不育是一个全球性的健康问题。'));
      ok('正常译文提到"请提供"以外的动词不误判', !tr7.looksMeta('该研究提供了新的证据［3］。'));
      ok('null 安全', tr7.looksMeta(null) === false && tr7.looksMeta('') === false);
    }
    const src = fs.readFileSync(path.join(ROOT, 'src', 'translate.js'), 'utf8');
    ok('回写前有 looksMeta 拦截分支', /else if \(looksMeta\(text\)\)/.test(src));
    ok('统计透出 stat.metaRejected', /stat\.metaRejected/.test(src));
    ok('导出表里带 looksMeta', /cleanLeftovers, looksMeta,/.test(src));
  }

  console.log('\n结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });
