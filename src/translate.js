/* ============================================================================
 * 灵译 · 翻译引擎 (translate.js)   © 2026 灵译 LingYi
 * ----------------------------------------------------------------------------
 * 完整流水线（每一步都可单独关闭）：
 *   ① 结构化分段    每段包上 ⟦n⟧，保证结构不被翻译引擎重排
 *   ② 翻译记忆      命中缓存直接复用 → 0 次接口调用
 *   ③ 术语库        用户术语替换成 ⟦T1⟧ 占位符 → 强制统一译名
 *   ④ 符号保护      数字/单位/上下标/希腊字母/参考文献编号 → ⟦P0⟧ 占位符
 *   ⑤ 调用引擎      腾讯云（普通翻译）或 DeepSeek（AI 智能翻译）
 *   ⑥ 还原 + 校验   填回占位符，并检查符号是否被模型改动
 *
 * 说明：占位符与分段标记靠前缀区分——分段标记是纯数字 ⟦12⟧，
 *       符号/术语占位符带前缀字母 ⟦P0⟧ / ⟦T1⟧，互不干扰。
 * ==========================================================================*/
(function (root, factory) {
  const core = (typeof module === 'object' && module.exports) ? require('./core.js') : root.LingyiCore;
  const glossary = (typeof module === 'object' && module.exports) ? require('./glossary.js') : root.LingyiGlossary;
  const tmMod = (typeof module === 'object' && module.exports) ? require('./tm.js') : root.LingyiTM;
  const mod = factory(core, glossary, tmMod);
  if (typeof module === 'object' && module.exports) module.exports = mod;
  root.LingyiTranslate = mod;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (core, glossary, tmMod) {
  'use strict';

  const LANG_NAME = {
    'zh-CN': 'Chinese', 'zh': 'Chinese', 'en': 'English', 'ja': 'Japanese',
    'ko': 'Korean', 'fr': 'French', 'de': 'German', 'es': 'Spanish',
    'ru': 'Russian', 'pt': 'Portuguese', 'it': 'Italian', 'ar': 'Arabic',
    'th': 'Thai', 'vi': 'Vietnamese'
  };
  const TENCENT_CODE = {
    'zh-CN': 'zh', 'zh': 'zh', 'en': 'en', 'ja': 'ja', 'ko': 'ko',
    'fr': 'fr', 'de': 'de', 'es': 'es', 'ru': 'ru', 'pt': 'pt',
    'it': 'it', 'ar': 'ar', 'th': 'th', 'vi': 'vi'
  };

  const TM = tmMod ? tmMod.TM : null;

  /** 引擎是否会保留分段标记的记忆（key = apiUrl + '|' + engine）
   *  true = 会保留（可批量）；false = 会改动（只能逐段）。会话内有效。 */
  const ENGINE_MARKER_RELIABLE = {};

  /* ==========================================================================
   * 传输层标记：⟦…⟧ 与引擎之间必须换一种"引擎不会吃掉"的写法
   * --------------------------------------------------------------------------
   * 实测（腾讯云机器翻译）：
   *   ⟦0⟧ / [[0]] / {{0}} / <0>  →  句首的标记会被直接丢弃
   *   ##0##                      →  绝大多数场景保留，但句首+上标符号(²)等场景仍会丢
   * 结论：**不能依赖引擎保留任何带内标记**。
   *   1) 先把 ⟦V12⟧/⟦P3⟧/⟦T4⟧ 换成 ##V12## 这类引擎友好写法（提高成功率）
   *   2) 翻译后逐批校验标记数量；一旦发现丢失，该批改用"逐段单独翻译"兜底
   *      —— 逐段翻译时没有标记，物理上不可能丢。
   * ======================================================================== */
  const MT_OPEN = '##', MT_CLOSE = '##';
  const TOKEN_RE = new RegExp(core.SEG_OPEN + '([VPT]?)(\\d+)' + core.SEG_CLOSE, 'g');

  /** 发送前：⟦V12⟧ → ##V12##（无字母前缀视为分段标记 V） */
  function encodeMarkers(text) {
    return String(text == null ? '' : text).replace(TOKEN_RE, (m, kind, num) => MT_OPEN + (kind || 'V') + num + MT_CLOSE);
  }
  /** 收到后：##V12## → ⟦12⟧，##P3## → ⟦P3⟧
   * 【健壮性】机器翻译会在标记内部插空格，实测腾讯云把 ##P0## 输出成
   * "## P0 ##"。旧正则只匹配 "##V12##" 这种无空格形式，导致
   * "##P0##" 只被替换掉半边，正文里残留 "#P0 ##" 这样的垃圾字符。
   * 这里允许 ## 与字母、字母与数字之间出现空白。 */
  function decodeMarkers(text) {
    return String(text == null ? '' : text)
      .replace(/##\s*V\s*(\d+)\s*##/g, (m, n) => core.SEG_OPEN + n + core.SEG_CLOSE)
      .replace(/##\s*([PT])\s*(\d+)\s*##/g, (m, k, n) => core.SEG_OPEN + k + n + core.SEG_CLOSE)
      /* 兜底：只剩半边 ## 的残缺标记（如 "#P0 ##"、"##P0 #"）直接清掉，
         避免脏字符进入译文。这些位置本来就是要被占位符替换的。 */
      .replace(/#{1,2}\s*([PT])\s*(\d+)\s*#*/g, (m, k, n) => core.SEG_OPEN + k + n + core.SEG_CLOSE);
  }
  /** 统计一段文本里所有标记的数量（用于发现引擎丢标记） */
  function countMarkers(text) {
    const m = String(text == null ? '' : text).match(/##\s*[VPT]?\d+\s*##/g);
    return m ? m.length : 0;
  }
  /** 取出一段文本里的所有标记（含编号），用于精确比对 */
  function listMarkers(text) {
    return String(text == null ? '' : text).match(/##\s*[VPT]?\d+\s*##/g) || [];
  }

  /** 批量翻译时给大模型的系统提示：只翻译，绝不改动结构与占位符 */
  function buildSystemPrompt(target, mode) {
    const lang = LANG_NAME[target] || target;
    const rules = [
      '你是一名专业学术文献翻译排版引擎。你的唯一任务是把用户给出的片段翻译成 ' + lang + '。',
      '',
      '严格遵守以下规则：',
      '1. 输入由若干片段组成，每个片段用 ##V数字## 标记包裹（首尾各一次）。',
      '   输出必须包含完全相同的标记：数量一致、编号一致、顺序一致，一个都不能少、不能多。',
      '   绝对不要翻译、改写、删除、重排这些标记，也不要自己新增标记。',
      '   特别注意：**开头那一个标记也必须原样出现在输出的最前面**。',
      '2. 片段内部可能出现 ##P0## ##T1## 这类占位符，它们代表数字、单位、公式、参考文献编号、',
      '   图表编号、希腊字母或已定术语。必须原样保留，不能翻译、不能改成别的写法、不能移动位置。',
      '3. 每个片段独立翻译，不要跨片段合并句子，不要输出任何解释、标题或多余文字。',
      '4. 保持片段内部的换行与分句结构；学术语气，术语前后统一。',
      '5. 上下标、括号、标点与原文形式对应（中文用全角，英文用半角）。'
    ];
    if (mode === 'polish') {
      rules.push('6. 在忠实原文的前提下润色译文，使其通顺、专业，但不得改动任何占位符。');
      rules.push('7. 若片段是参考文献条目（以作者名+逗号开头）：作者姓名保留英文原文（含缩写），' +
        '标题、期刊名、年份、卷期、页码等其余内容全部译成中文。期刊缩写也要译出中文全称（如 Fertil Steril 译"生育与不育"、' +
        'Hum Reprod 译"人类生殖"、Am J Obstet Gynecol 译"美国妇产科杂志"），不要保留英文缩写，也不要音译作者名。');
    }
    return rules.join('\n');
  }

  /* 这些字样代表"这个引擎整体不可用"（额度用完 / 鉴权失败 / 欠费），
   * 重试没有意义，只能换引擎。
   * 真实故障：腾讯云 2026-11 免费额度耗尽，云函数返回
   *   {"code":-1,"result":"所有引擎均失败 → tencent: service free amount of this month has been used up"}
   * 旧代码把它当普通失败 → 逐段兜底也全失败 → 静默输出**全文未翻译**的文件。 */
  const FATAL_RE = /free amount|used up|quota|额度|欠费|余额|UNAUTHORIZED|Unauthorized|AUTH_FAILED|invalid.*(key|credential|secret)|验证失败|鉴权|not authorized|insufficient/i;

  function isFatalMessage(msg) {
    return FATAL_RE.test(String(msg || ''));
  }

  /* 云函数自己也会做引擎降级（请求的引擎挂了就用别的兜底），
   * 并把实际使用的引擎写在响应里。记下来，最后告诉用户"实际用的是哪个"。 */
  let lastServerEngine = null;
  let lastServerFellBack = false;

  async function callOnce(opts) {
    const f = opts.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    if (!f) throw new Error('当前环境不支持 fetch');
    const eng = opts.engine || 'tencent';
    const body = {
      text: encodeMarkers(opts.text),          // ⟦V3⟧ → ##V3##（引擎友好写法）
      target: TENCENT_CODE[opts.target] || opts.target,
      engine: eng
    };
    if (eng === 'deepseek') body.system = opts.system;

    let res;
    /* 请求必须带超时：云函数偶发挂住时，没有超时的 fetch 会一直 pending，
     * 整篇翻译就此卡死（真实故障：939 段的稿子停在 58 段、界面无任何反馈
     * 十几分钟）。超时按"可重试"处理，不当致命错误。 */
    const timeoutMs = opts.timeoutMs == null ? 60000 : opts.timeoutMs;
    let timer = null;
    let ctrl = null;
    if (typeof AbortController !== 'undefined' && timeoutMs > 0) {
      ctrl = new AbortController();
      timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, timeoutMs);
    }
    try {
      res = await f(opts.apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl ? ctrl.signal : undefined
      });
    } catch (netErr) {
      if (netErr && (netErr.name === 'AbortError' || netErr.code === 'ABORT_ERR')) {
        const te = new Error('翻译请求超时（' + Math.round(timeoutMs / 1000) + ' 秒）');
        te.timeout = true;
        throw te;
      }
      const e = new Error('无法连接翻译服务：' + (netErr && netErr.message || netErr));
      e.fatal = true;                       // 网络断了/地址错 → 换引擎也没用，但要停下来
      e.network = true;
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }

    /* 先把正文读成文本，再解析：500 时 body 里往往带着真实原因
     * （"额度用完"就写在这里），旧代码直接 res.json() 会把它丢掉。
     * 兼容只提供 json() 的测试替身。 */
    let rawText = '';
    let data = null;
    if (typeof res.text === 'function') {
      rawText = await res.text();
      try { data = rawText ? JSON.parse(rawText) : null; } catch (e) { data = null; }
    } else if (typeof res.json === 'function') {
      try { data = await res.json(); } catch (e) { data = null; }
      rawText = data ? JSON.stringify(data) : '';
    } else {
      data = null;
    }

    if (data && data.code === 0 && typeof data.result === 'string') {
      if (data.engine) {
        lastServerEngine = data.engine;
        if (data.fellBack) lastServerFellBack = true;
      }
      return decodeMarkers(data.result);     // ##V3## → ⟦3⟧
    }

    const msg = (data && data.result) || ('HTTP ' + res.status + ' ' + String(rawText || '').slice(0, 200)) || '翻译接口返回错误';
    const e = new Error(msg);
    e.status = res.status;
    e.engine = eng;
    /* HTTP 5xx / 429 / 鉴权类错误都视为"引擎不可用" */
    e.fatal = !!isFatalMessage(msg) || res.status >= 500 || res.status === 429 || res.status === 401 || res.status === 403;
    throw e;
  }

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  /* 分段标记（⟦1⟧ 与闭合的 ⟧1⟧）必须从译文里彻底剥掉：它们是程序自己加的，
   * 不是原文内容。实测 **DeepSeek 会把它们原样写回**（百度会直接丢掉），
   * 于是逐段兜底那条路的产出带着 "⟦1⟧" 一路进了 Word 正文 ——
   * 用户看到每个段落开头都有一个 ⟦1⟧（真实故障）。
   * 注意：不能碰占位符 ⟦P0⟧ / ⟦T1⟧，它们还要靠 glossary.restore 还原。 */
  /* 兜底清理：模型偶尔会返回本段根本没出现过的占位符编号（例如整批里的
   * ⟦P12⟧ 落到了只有 5 个符号的段落上），glossary.restore 认不出来就留在
   * 译文中，用户会看到 "IVS⟦P12⟧T 多态性"。这里按编号尽力还原，编号不存在
   * 就直接删掉占位符本身，绝不把 ⟦P12⟧ 这种垃圾留在正文里。 */
  function cleanLeftovers(text, unit) {
    if (text == null) return { text: text, hits: 0 };
    const items = (unit && unit.items) || [];
    let hits = 0;
    const pick = (d) => {
      const it = items[Number(d)];
      return (it && it.text != null) ? it.text : '';
    };
    const out = String(text)
      .replace(/\u27e6\s*([PT])(\d+)\s*\u27e7/g, function (m, kind, d) { hits++; return pick(d); })
      .replace(/##\s*([PT])(\d+)\s*##/g, function (m, kind, d) { hits++; return pick(d); })
      .replace(/\u27e6|\u27e7/g, '')
      /* 引擎偶尔只回半截标记（"##"），句子末尾就挂个 "PL##"。
       * 正常正文里不会出现连续两个 #，这里一并清掉再收拾标点前的空格。 */
      .replace(/\s*#{1,}\s*/g, ' ')
      .replace(/\s+([，。；、！？：])/g, '$1')
      .trim();
    return { text: out, hits: hits };
  }

  /* 模型"没有翻译、而是回答了一句指令"的典型说法。
   * 真实故障：一段单位信息被翻成
   *   "请提供需要翻译的文献片段（含 ##V 数字 ## 标记与占位符），我会按照格式输出译文。"
   * 这句话直接写进了论文正文，必须拦掉（当作该段翻译失败，保留原文）。 */
  const META_RE = /请提供|请发送|请给出|请把.{0,8}(发|贴)|我会(按照|根据).{0,10}(格式|要求|标记)|我需要.{0,10}(片段|文本|原文|内容)|please (provide|send|paste)/i;

  function looksMeta(text) {
    if (!text) return false;
    return META_RE.test(String(text));
  }

  /* 找出"参考文献"章节的块 id 集合（从标题起到文末）。
   * 同时认 "References" "REFERENCES" "Bibliography" "Literature Cited"
   * "参考文献" 以及带编号的 "7. References"。 */
  const REF_HEAD_RE = /^\s*(?:\d+(\.\d+)*\.?\s*)?(?:references?|bibliography|literature\s+cited|works\s+cited|参考文献)\s*[:：]?\s*$/i;

  /* 一条"参考文献条目"长什么样：以 [1] 开头、以 "姓, 名首字母." 开头、
   * 或带 [CrossRef]/[PubMed] 这类标记、或"期刊 年份;卷:页"。
   * 为什么要判内容而不是"从标题到文末一律跳过"：首页版式里 References 标题
   * 可能被排在正文之前（侧栏/通栏错位），一旦置位就把**后面所有正文**（结论、
   * 作者贡献、基金）都当参考文献跳过，用户看到的就是"第 16 页往后没翻译"。 */
  function looksLikeReference(t) {
    const s = String(t || '').trim();
    if (!s) return true;
    if (/^\[\d+\]/.test(s)) return true;
    if (/^(?:\d+\.\s*)?[A-Z][A-Za-z\-'\u00c0-\u024f]+,\s*[A-Z]\./.test(s)) return true;
    if (/\[(?:CrossRef|PubMed|PubMed Central|Google Scholar)\]/i.test(s)) return true;
    if (/\b(?:19|20)\d{2}\s*[;,]\s*\d+\s*[,:]/.test(s)) return true;
    /* 期刊"卷(期):页码"形态，如 2023;25(1):58-65. —— 中文条目也常见 */
    if (/\d+\s*\(\s*\d+\s*\)\s*:\s*\d+/.test(s)) return true;
    return false;
  }

  function collectReferenceBlocks(ir) {
    const ids = new Set();
    let inRefs = false;
    const blockText = (b) => (b && b.runs ? b.runs.map(r => r.t || '').join('') : '');
    const scan = (blocks) => {
      for (const b of blocks || []) {
        if (!b) continue;
        if (b.type === 'container') {
          for (const col of b.columns || []) scan(col.blocks);
          if (inRefs) ids.add(b.id);
          continue;
        }
        const t = blockText(b);
        if (!inRefs && REF_HEAD_RE.test(t)) { inRefs = true; ids.add(b.id); continue; }
        /* 进入参考文献区之后，只跳过"确实像条目"的块；结论、作者贡献、
         * 基金声明这类正常段落照样翻译（否则整段英文留在译文里）。 */
        if (inRefs && (looksLikeReference(t) || t.trim().length < 12)) ids.add(b.id);
      }
    };
    scan(ir && ir.blocks);
    return ids;
  }

  function stripSegMarkers(text) {
    if (text == null) return text;
    return String(text)
      .replace(/\u27e6\s*\d+\s*\u27e7/g, '')
      .replace(/\u27e7\s*\d+\s*\u27e7/g, '');
  }

  /** 模型"我没看到原文"的客套回复：不能当译文用（真实故障）。 */
  function isChatterReply(text) {
    const t = String(text || '').trim();
    if (!t) return false;
    /* 任何"客套/拒答"开头的短回复都不当译文：实测模型对只有一两个字的
     * 表格单元会回"抱歉，您只发送了"平"，没有提供需要翻译的原文……"，
     * 这种句子一旦写进 Word，整张表就毁了。 */
    if (/^(抱歉|很抱歉|对不起|不好意思|我无法|无法翻译|请提供|请您提供)/.test(t) && t.length <= 300) return true;
    return /(没有|未)(提供|收到|看到).{0,12}(原文|文本|内容)|请(提供|把|发送).{0,8}(原文|文本|内容)/.test(t) && t.length <= 300;
  }

  /** 逐片段兜底翻译（批量标记被破坏时使用） */
  async function translateOneByOne(units, opts, onProgress) {
    const out = new Array(units.length).fill(null);
    /* 串行逐段翻译太慢：939 段 × 2.6 秒 ≈ 40 分钟。云函数本身能并发，
     * 这里用小并发把墙钟时间压到 1/3~1/4，同时保留"连续致命才放弃"的语义。 */
    const limit = Math.max(1, Math.min(6, opts.concurrency || 3));
    let next = 0, done = 0, fatalCount = 0, stopped = false;
    const runOne = async function () {
      while (!stopped) {
        const i = next++;
        if (i >= units.length) return;
        let text = null;
        try {
          text = await callOnce(Object.assign({}, opts, {
            text: units[i].payload != null ? units[i].payload : units[i].text,
            engine: opts.fallbackEngine || 'tencent'
          }));
          fatalCount = 0;
        } catch (e) {
          text = null;
          /* 致命错误（额度用完/鉴权失败）不要一段一段地重试几百次 ——
           * 那样只是把"静默输出原文"拖得更久。连续 3 段都致命就向上抛，
           * 由 translateIR 换引擎或明确报错。 */
          if (e && e.fatal) {
            fatalCount++;
            if (fatalCount >= 3 || units.length === 1) { stopped = true; throw e; }
          }
        }
        out[i] = text == null ? null : stripSegMarkers(text);
        if (onProgress) onProgress(++done, units.length);
        await sleep(opts.delay == null ? 120 : opts.delay);   // 真正的 QPS 限流在云函数里做
      }
    };
    const workers = [];
    for (let k = 0; k < Math.min(limit, units.length); k++) workers.push(runOne());
    await Promise.all(workers);
    return out;
  }

  /* --------------------------------------------------- 与翻译记忆/术语库协作 */

  function tmLookup(unit, opts) {
    if (!TM || opts.useTM === false) return null;
    return TM.get(unit.text, opts.target, opts.engine);
  }

  function tmStore(unit, opts, translated) {
    if (!TM || opts.useTM === false) return;
    TM.set(unit.original, opts.target, opts.engine, translated);
  }

  /**
   * 主流程：翻译整份 IR
   * @param {Object} ir 中间表示
   * @param {Object} opts {
   *   apiUrl, target, engine('tencent'|'deepseek'), mode('normal'|'polish'),
   *   maxChars, delay, retries, fetchImpl,
   *   terms: [{src,dst,lang,caseSensitive}],  术语库
   *   useTM: true,                            是否使用翻译记忆
   *   protectSymbols: true,                   是否保护符号
   *   onProgress(done,total,msg)
   * }
   */
  async function translateIR(ir, opts) {
    opts = opts || {};
    const units = core.eachTextUnit(ir);

    /* 参考文献列表：期刊名与作者名要不要翻，各家口味不同，但把
     * "Asian J Androl. 2023;25(1):58–65" 翻成中文夹英文是最难看的，
     * 也白烧额度（一篇论文的引文常占 30%+ 的字符）。
     * 默认从 "References / 参考文献" 这个标题开始，到文末整段跳过。
     * 想翻就传 skipRefs: false。 */
    const skipIds = collectReferenceBlocks(ir);
    if (opts.skipRefs !== false) {
      for (const u of units) {
        if (skipIds.has(u.blockId)) u.skipRefs = true;
      }
    }
    const stat = {
      total: units.length, translated: 0, fallback: 0, fromCache: 0,
      termsApplied: 0, symbols: 0, tmSaved: 0, missingSymbols: [], calls: 0,
      markerLoss: 0, perSegmentFallback: 0, symbolRetries: 0, unitRetries: 0,
      skippedRefs: units.filter(u => u.skipRefs).length
    };
    if (!units.length) return stat;

    const useGlossary = opts.protectSymbols !== false || (opts.terms && opts.terms.length);
    const terms = (opts.terms || []).filter(t => !t.lang || t.lang === opts.target || t.lang === 'auto');

    if (opts.onProgress) opts.onProgress(0, units.length, '准备翻译…');

    /* ---- 1) 翻译记忆 + 占位符保护 ---- */
    const todo = [];
    for (const u of units) {
      u.original = u.text;
      /* 参考文献整段保留原文 */
      if (u.skipRefs) continue;
      /* 空片段一律不送翻译：模型收到"没有原文"会回一句
       * "抱歉，我已经收到了您的翻译请求，但没有提供需要翻译的原文……"，
       * 这句话会被当成译文写进 Word（真实故障，出现在空白表格单元里）。 */
      if (!String(u.text == null ? '' : u.text).trim()) continue;

      const cached = tmLookup(u, opts);
      if (cached != null) {
        core.applyTranslation(ir, u, cached);
        stat.fromCache++; stat.translated++;
        continue;
      }

      if (useGlossary) {
        const p = glossary.protect(u.text, { terms: terms, targetLang: opts.target });
        u.payload = p.text;
        u.items = p.items;
        stat.termsApplied += p.items.filter(x => x.kind === 'term').length;
        stat.symbols += p.items.filter(x => x.kind === 'symbol').length;
      } else {
        u.payload = u.text;
        u.items = [];
      }
      todo.push(u);
    }

    if (!todo.length) {
      if (opts.onProgress) opts.onProgress(units.length, units.length, '全部命中翻译记忆，零调用');
      saveTM();
      return stat;
    }

    /* ---- 2) 按保护后的长度分批 ---- */
    let batches = core.buildBatches(todo.map(u => ({ text: u.payload, ref: u })), opts.maxChars || 4000);
    /* perSegment：一块一请求（引擎物理上不可能把相邻两行的译文并进一段——
     * 真实故障：Frontiers 首页"单位行 + 引文署名"被并成
     * "1中国武汉…，Wu K, Wan M, …"，我的合并检测只认"译文里包含另一段原文"，
     * 译文里含的是另一段"译文"就抓不到）。慢，但逐行最稳。 */
    if (opts.perSegment) {
      const singles = [];
      for (const b of batches) for (const it of b.items) singles.push({ items: [it] });
      batches = singles;
    }

    const system = buildSystemPrompt(opts.target, opts.mode);
    let engine = opts.engine || 'tencent';

    /* 引擎人话名（界面上要用） */
    const ENGINE_NAME = { tencent: '腾讯云', baidu: '百度翻译', deepseek: 'DeepSeek' };
    const engineName = e => ENGINE_NAME[e] || e;

    /* ---- 3) 逐批翻译 ----
     * 实测：腾讯云机器翻译会随机丢弃句首的标记（⟦⟧ 和 ##n## 都会丢），
     * 一旦标记被丢，这一批的分段就对不上了。处理策略：
     *   · 先按批翻译（快，接口调用少）
     *   · 发现标记丢失 → 该批改用「逐段翻译」（请求里只有一个片段，
     *     标记由程序自己加，物理上不可能丢）
     *   · 若连续两批都丢标记，说明这个引擎不靠谱，后面直接全部逐段，
     *     不再浪费重试时间
     * mode='safe' 时跳过批量，直接逐段（最稳，但调用次数=片段数）
     */
    const safeMode = opts.mode === 'safe';

    /* 引擎可靠性记忆：同一个"地址+引擎"组合只要证明过会破坏标记，
     * 之后的文档直接走逐段，不必再从头踩一遍坑（这是"翻译偏慢"的主因之一）。 */
    let relKey = String(opts.apiUrl || '') + '|' + String(engine);
    let knownBad = ENGINE_MARKER_RELIABLE[relKey] === false;
    let reliable = !safeMode && !knownBad;
    if (safeMode || knownBad) {
      if (opts.onProgress) {
        opts.onProgress(0, units.length, safeMode
          ? '安全模式：逐段翻译（最稳）'
          : '该引擎已知会改动分段标记，直接逐段翻译（更稳）');
      }
    }
    let consecutiveLoss = 0;

    let done = stat.fromCache;
    const finishedUnits = new Set();

    /* 单个引擎的一整轮翻译。致命错误（额度/鉴权）向上抛，交给下面的换引擎逻辑。 */
    async function runBatchPass() {
    const beforeTranslated = stat.translated;
    const pendingAtStart = units.filter(u => !finishedUnits.has(u)).length;
    let lastErr = null;          /* 这一轮里最有说服力的失败原因（用于报错文案） */
    /* 跨批上下文：批与批之间模型看不到上一批，指代（"该研究""这些患者"）
     * 和缩写在跨段时经常断掉。带上上一批最后一段原文与译文作为"仅供参照的
     * 上文"（要求模型不要翻译它），能让段落之间的衔接稳定得多。 */
    let prevContext = '';
    async function processBatch(batch) {
      /* 换引擎重跑时，已经翻好的批直接跳过，不重复烧额度 */
      if (batch.items.every(x => finishedUnits.has(x.ref))) return;
      const refs = batch.items.map(x => x.ref);
      /* 这批理应带回的标记（分段标记 + 占位符），用于发现引擎"吃掉"标记 */
      const wantMarkers = batch.items.reduce(
        (a, x) => a + 2 + ((x.ref && x.ref.items) ? x.ref.items.length : 0), 0);
      let payloads = null;
      let attempt = 0;
      /* 重试次数：批量失败时的重试是有价值的（实测随机性），但不宜多。
       * 因为"标记+占位符紧邻"（##V0####P0##）这种形态丢标记概率明显更高，
       * 反复重试只会白等，所以默认只重试 1 次。 */
      const retries = reliable ? (opts.retries == null ? 1 : opts.retries) : 0;
      let lostMarkers = false;

      while (reliable && attempt <= retries && !payloads) {
        try {
          const sys = prevContext
            ? system + '\n\n【上文参照】以下是紧邻本批之前的内容，仅用于保持术语、指代和语气一致，不要翻译：\n' + prevContext
            : system;
          const raw = await callOnce({
            apiUrl: opts.apiUrl, text: batch.text, target: opts.target,
            engine: engine, system: sys, fetchImpl: opts.fetchImpl
          });
          stat.calls++;
          /* 标记少了 → 这一批不可信。注意：实测丢失是随机的（同一批重发多数能好），
           * 所以先重试同一批；只有反复失败才降级为逐段翻译。 */
          if (wantMarkers > 0 && listMarkers(raw).length < wantMarkers) {
            stat.markerLoss++;
            lostMarkers = true;
            throw new Error('引擎丢失标记（期望 ' + wantMarkers + ' 个，返回 ' + listMarkers(raw).length + ' 个）');
          }
          const parsed = core.parseSegments(raw, batch.items.length);
          /* 有些引擎（尤其 LLM）会把标记挪到译句中间，或重复一遍；
           * 标记总数对得上、但切片里仍可能夹着 ⟦n⟧ —— 这里统一剥掉。 */
          const cleaned = parsed.map(x => (x == null ? x : stripSegMarkers(x)));
          const got = cleaned.filter(x => x != null && x !== '').length;
          if (got >= Math.max(1, Math.ceil(batch.items.length * 0.9))) payloads = cleaned;
        } catch (e) {
          if (e && e.fatal) lastErr = e;
          if (!lostMarkers) await sleep(600 * (attempt + 1));
        }
        attempt++;
      }

      if (lostMarkers) {
        consecutiveLoss++;
        /* 实测：标记丢失是"随机"的，同一批重发多数能成功（10/10 通过）。
         * 所以策略是"批量为主、重试纠正"：
         *   · 单批重试仍失败 → 只把这一批降级为逐段，继续尝试批量翻译（快）
         *   · 累计失败批次过多 → 才判定该引擎整体不可靠，后续全逐段
         * 这样既不牺牲速度，也不会丢符号。 */
        const giveUp = opts.batchLossLimit == null ? 2 : opts.batchLossLimit;
        if (consecutiveLoss >= giveUp && reliable) {
          reliable = false;
          ENGINE_MARKER_RELIABLE[relKey] = false;
          if (opts.onProgress) {
            opts.onProgress(done, units.length,
              '当前引擎较易改动分段标记，后续改为逐段翻译（更稳，速度稍慢）');
          }
        }
      } else if (payloads) {
        consecutiveLoss = 0;
        if (ENGINE_MARKER_RELIABLE[relKey] === undefined) ENGINE_MARKER_RELIABLE[relKey] = true;
      }

      let fromFallback = false;
      if (!payloads) {
        /* 逐段单独翻译：请求里只有一个片段，标记由程序自己包，物理上不可能丢 */
        payloads = await translateOneByOne(refs, {
          apiUrl: opts.apiUrl, target: opts.target, system: system,
          engine: engine, fetchImpl: opts.fetchImpl, delay: opts.delay, fallbackEngine: engine,
          concurrency: opts.concurrency
        }, null);
        stat.calls += refs.length;
        stat.perSegmentFallback += refs.length;
        fromFallback = true;
      }

      /* 批量翻译时引擎偶尔把相邻两段的译文并进一段（另一段留空），例如
       * 作者名格与单位格并成一句（真实故障：Frontiers 首页
       * ", Cui Li, Xiaomin Zhou,Kemei Wu, Miaomiao Wan"）。
       * 检测：某段译文里完整包含同批另一段的原文（去非字母数字、小写后
       * 仍包含、且该原文 ≥8 字符）→ 这两段都作废，逐段单独重译。
       * 逐段回退模式不存在跨段合并，直接跳过。 */
      if (!fromFallback) {
        try {
          for (let i = 0; i < refs.length; i++) {
            const p = payloads[i] == null ? null : String(stripSegMarkers(payloads[i]));
            if (p == null || p === '') continue;
            const pn = p.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
            for (let j = 0; j < refs.length; j++) {
              if (i === j) continue;
              const o = String(refs[j].payload || refs[j].text || '').trim();
              if (o.length < 8) continue;
              const on = o.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
              if (on.length >= 8 && pn.includes(on)) { payloads[i] = null; payloads[j] = null; break; }
            }
          }
          for (let i = 0; i < refs.length; i++) {
            if (payloads[i] != null) continue;
            const u = refs[i];
            if (!String(u.payload || u.text || '').trim()) continue;
            try {
              const again = await translateOneByOne([u], {
                apiUrl: opts.apiUrl, target: opts.target, system: system,
                engine: engine, fetchImpl: opts.fetchImpl, delay: opts.delay, fallbackEngine: engine,
                concurrency: 1
              }, null);
              stat.calls++;
              if (again[0] != null && again[0] !== '') payloads[i] = again[0];
            } catch (e) { /* 保留原文，不因加固逻辑拖垮主流程 */ }
          }
        } catch (e) { /* 检测只是加固，失败不影响翻译 */ }
      }

      /* 用这一批的最后一段更新"上文参照"（原文 + 已有译文各取尾部）。
       * perSegment（一块一请求）模式下禁用：模型会把上文译文字面抄进输出
       * （真实故障：原位 PDF 侧栏版权行译文 = 前一块正文译文 + 版权译文）。 */
      try {
        if (!opts.perSegment) {
          const li = batch.items[batch.items.length - 1];
          const lt = payloads && payloads[payloads.length - 1];
          if (li && li.ref && lt != null) {
            prevContext = '原文：' + String(li.ref.original || li.text || '').slice(-300) +
              '\n译文：' + String(stripSegMarkers(lt)).slice(-300);
          }
        }
      } catch (e) { /* 上下文只是锦上添花，失败不影响翻译 */ }

      /* 逐段处理：发现占位符被引擎吞掉时，单独重译这一段。
       * 实测这类丢失是随机的（同一段重发往往就能保住），所以重试非常有效。 */
      for (let i = 0; i < refs.length; i++) {
        const u = refs[i];
        const raw = payloads[i] == null ? payloads[i] : stripSegMarkers(payloads[i]);
        let text = null;
        let lost = [];

        if (raw != null && raw !== '') {
          if (isChatterReply(raw)) {
            /* 模型回了"抱歉，没有提供原文"这类客套话：当作没翻，保留原文，
             * 绝不把这句话写进正文。 */
            text = null;
          } else if (u.items && u.items.length) {
            const r0 = glossary.restore(raw, u.items);
            text = r0.text;
            lost = r0.missing || [];
          } else {
            /* 没开保护时也可能残留 ##Tn## 形态，稳妥起见再解一次 */
            text = decodeMarkers(raw);
          }
        }

        let tries = 0;
        const maxUnitRetry = (u.items && u.items.length) ? (opts.unitRetries == null ? 4 : opts.unitRetries) : 0;
        while (lost.length && tries < maxUnitRetry) {
          tries++;
          try {
            const again = await translateOneByOne([u], {
              apiUrl: opts.apiUrl, target: opts.target, system: system,
              engine: engine, fetchImpl: opts.fetchImpl, delay: opts.delay, fallbackEngine: engine,
              concurrency: opts.concurrency
            }, null);
            stat.calls++;
            if (again[0] != null && again[0] !== '') {
              const r2 = glossary.restore(again[0], u.items);
              /* 只有这次丢得更少才采用，避免越试越差 */
              if ((r2.missing || []).length < lost.length) {
                text = r2.text;
                lost = r2.missing || [];
              }
            }
          } catch (e) { /* 忽略，保留已有结果 */ }
        }
        stat.symbolRetries += tries;
        stat.unitRetries += tries;

        if (text == null || text === '') {
          core.applyTranslation(ir, u, null);
          stat.fallback++; done++;
          /* 注意：**失败不要标记 finishedUnits** —— 换引擎重跑时必须重试这一段。
           * （曾经的 bug：不分成败都 add，导致第二个引擎整批被跳过、
           *   一段都没翻却"顺利跑完"，最后报"没有任何译文"。） */
        } else if (looksMeta(text)) {
          /* 模型没翻译，而是回了句"请提供需要翻译的文献片段…"。
           * 这种内容绝不能写进正文（真实故障：该句原样出现在论文单位栏里）。 */
          stat.metaRejected = (stat.metaRejected || 0) + 1;
          core.applyTranslation(ir, u, null);
          stat.fallback++; done++;
        } else {
          if (lost.length) stat.missingSymbols = stat.missingSymbols.concat(lost);
          const cleaned = cleanLeftovers(text, u);
          if (cleaned.hits) stat.leftoverPlaceholders = (stat.leftoverPlaceholders || 0) + cleaned.hits;
          text = cleaned.text;
          core.applyTranslation(ir, u, text);
          tmStore(u, opts, text);
          stat.tmSaved++;
          stat.translated++; done++;
          finishedUnits.add(u);
        }
      }

      if (opts.onProgress) opts.onProgress(done, units.length, '已翻译 ' + done + '/' + units.length + ' 段');
      await sleep(opts.delay == null ? 200 : opts.delay);
    }

    /* perSegment 是一块一请求、批数≈块数：顺序跑太慢（实测 8 页综述需 1 小时+，
     * 触发 figcheck 的 30 分钟轮询上限）。perSegment 已禁用 prevContext，
     * 块与块之间没有依赖（applyTranslation 只写自己的块），用 6 并发池跑。 */
    if (opts.perSegment) {
      let next = 0;
      const N = Math.max(1, Math.min(6, batches.length));
      await Promise.all(Array.from({ length: N }, async () => {
        while (true) {
          const b = batches[next++];
          if (!b) break;
          await processBatch(b);
        }
      }));
    } else {
      for (const batch of batches) await processBatch(batch);
    }

    /* 这一轮该翻的段落一段都没翻出来 → 判定"该引擎不可用"，
     * 抛致命错误交给上层换引擎。
     * 这一步是这次事故（腾讯云额度用完 → 静默输出 0 中文 docx）的关键：
     * 旧代码把"每段都失败"当成正常的 fallback，于是整轮"顺利跑完"。 */
    if (pendingAtStart > 0 && stat.translated === beforeTranslated) {
      const err = lastErr || new Error('该引擎没有返回任何译文');
      err.fatal = true;
      throw err;
    }
    }

    /* ---- 4) 引擎自动切换 ----
     * 真实故障（2026-11）：腾讯云当月 500 万字符免费额度用完，云函数对每个
     * 翻译请求都返回 HTTP 500 duration "service free amount of this month has
     * been used up"。旧逻辑把失败当"保留原文"，于是一份 25 页的论文被
     * 静默输出成 0 个中文字符的 docx —— 用户以为"翻译没成功"却看不到原因。
     *
     * 现在：
     *   · 致命错误（额度/鉴权/5xx）→ 自动换成下一个可用引擎继续翻
     *   · 全部引擎都不可用 → 抛错，由界面明确提示（绝不输出假装完成的原文）
     */
    const ENGINE_ORDER = ['deepseek', 'baidu', 'tencent'];
    const engineQueue = [engine].concat(ENGINE_ORDER.filter(e => e !== engine));
    const shortMsg = m => String(m || '').replace(/\s+/g, ' ').slice(0, 90);

    for (let ei = 0; ei < engineQueue.length; ei++) {
      const eng = engineQueue[ei];
      engine = eng;
      relKey = String(opts.apiUrl || '') + '|' + String(eng);
      knownBad = ENGINE_MARKER_RELIABLE[relKey] === false;
      reliable = !safeMode && !knownBad;
      stat.engine = eng;
      try {
        await runBatchPass();
        break;                                   // 顺利跑完，不再换引擎
      } catch (e) {
        const last = (ei === engineQueue.length - 1);
        if (!e || !e.fatal || last) {
          /* 换不动了：把"已经翻好多少"讲清楚，然后中止，让界面报错 */
          const err = new Error(
            '翻译服务不可用：' + shortMsg(e && e.message) +
            (stat.translated ? '（已翻译 ' + stat.translated + ' / ' + units.length + ' 段）' : '') +
            '。请更换引擎（推荐 DeepSeek 或百度翻译），或检查云函数额度。'
          );
          err.fatal = true;
          err.engine = eng;
          err.stat = stat;
          throw err;
        }
        stat.engineFailures = (stat.engineFailures || []).concat([{ engine: eng, message: shortMsg(e.message) }]);
        stat.engineSwitched = (stat.engineSwitched || 0) + 1;
        if (opts.onProgress) {
          opts.onProgress(done, units.length,
            '「' + engineName(eng) + '」不可用（' + shortMsg(e.message) + '），自动切换为「' +
            engineName(engineQueue[ei + 1]) + '」继续翻译');
        }
      }
    }

    /* ---- 5) 兜底校验：一段都没翻成，就绝不能当成功 ----
     * 这条断言是这次事故的护栏：宁可报错，也不产出"看着完成了、其实全是原文"的文件。 */
    const translatable = units.length - (stat.skippedRefs || 0);
    if (!stat.translated && translatable > 0) {
      const err = new Error('翻译没有产生任何译文（' + translatable + ' 段全部失败）。' +
        '常见原因：腾讯云/百度当月免费额度用完、密钥失效、或网络被拦截。请更换引擎后重试。');
      err.fatal = true;
      err.stat = stat;
      throw err;
    }

    /* 云函数端的降级结果：告诉用户实际是哪个引擎翻的 */
    if (lastServerEngine) stat.serverEngine = lastServerEngine;
    if (lastServerFellBack) stat.serverFellBack = true;

    saveTM();
    return stat;
  }

  let _saveTimer = null;
  function saveTM() {
    if (!TM) return;
    if (_saveTimer) clearTimeout(_saveTimer);
    _saveTimer = setTimeout(() => TM.save(), 400);
  }

  return {
    translateIR, callOnce, buildSystemPrompt, translateOneByOne,
    encodeMarkers, decodeMarkers, countMarkers, listMarkers, stripSegMarkers, cleanLeftovers, looksMeta,
    collectReferenceBlocks,
    LANG_NAME, TENCENT_CODE
  };
});
