'use strict';
/**
 * 灵译 · 翻译云函数（腾讯云 SCF / Node.js 18+）
 * ---------------------------------------------------------------------------
 * 引擎路由（由请求体 engine 决定）：
 *   tencent  → 腾讯云机器翻译（便宜、快、通用质量）
 *   baidu    → 百度翻译开放平台（新增；100 万字符终身免费，学术质量通常好于通用 MT）
 *   deepseek → DeepSeek 大模型翻译（质量最好，按 token 计费）
 *   reformat → 仅排版（不翻译）
 *
 * 环境变量（全部在「函数配置 → 环境变量」里设置，绝不写进代码）：
 *   TMT_SECRET_ID / TMT_SECRET_KEY    腾讯云 API 密钥
 *   BAIDU_APP_ID / BAIDU_APP_KEY      百度翻译开放平台 APPID / 密钥
 *   DEEPSEEK_API_KEY                  DeepSeek API Key
 *   DEFAULT_ENGINE                    可选，默认引擎（默认 tencent）
 *   BAIDU_QPS_MS                      可选，百度免费版限 QPS=1，默认 1100 毫秒间隔
 *
 * 请求：POST { text, target, engine, system?, mode? }
 * 响应：200 { code: 0, result }        失败：{code:-1, result: '错误信息'}
 *
 * 重要：本函数只做「翻译」，不做重排。文本里的 ⟦n⟧（分段标记）、
 *       ⟦P0⟧（符号占位符）、⟦T1⟧（术语占位符）必须原样保留，
 *       翻译前会校验、翻译后会复核，异常直接报错让前端兜底，
 *       避免出现「符号丢失但看起来成功」的静默错误。
 */
const crypto = require('crypto');

/* 用 Node 18 自带的 fetch 顶替 axios。
 * 目的：云函数不再依赖 node_modules，可以直接「本地上传 zip」部署
 * （zip 里只有 index.js + package.json，几 KB，上传秒完成）。
 * 保留 axios 那套 { data } 的返回结构，下面的业务代码一行不用改。 */
async function httpJson(url, opts) {
    const o = opts || {};
    const init = { method: o.method || 'GET', headers: Object.assign({}, o.headers || {}) };
    if (o.data !== undefined) {
        init.body = typeof o.data === 'string' ? o.data : JSON.stringify(o.data);
        if (!init.headers['Content-Type']) init.headers['Content-Type'] = 'application/json';
    }
    if (o.timeout) init.signal = AbortSignal.timeout(o.timeout);
    const res = await fetch(url, init);
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch (e) { /* 非 JSON 就原样返回字符串 */ }
    if (res.status >= 400) {
        const err = new Error('HTTP ' + res.status + (typeof data === 'string' ? '' : ' ' + JSON.stringify(data).slice(0, 200)));
        err.data = data;
        throw err;
    }
    return { status: res.status, data };
}

const axios = {
    post: function (url, data, o) {
        return httpJson(url, Object.assign({ method: 'POST', data: data }, o || {}));
    },
    get: function (url, o) {
        const opt = o || {};
        const pairs = opt.params ? Object.keys(opt.params).map(function (k) {
            return encodeURIComponent(k) + '=' + encodeURIComponent(opt.params[k]);
        }) : [];
        return httpJson(url + (pairs.length ? '?' + pairs.join('&') : ''), { method: 'GET', timeout: opt.timeout });
    }
};

/* ==================== 腾讯云机器翻译 ==================== */
const HOST = 'tmt.tencentcloudapi.com';
const SERVICE = 'tmt';
const ACTION = 'TextTranslate';
const VERSION = '2018-03-21';
const REGION = 'ap-guangzhou';

function getSignature(secretId, secretKey, payload, timestamp) {
    const headers = {
        'Content-Type': 'application/json',
        'Host': HOST,
        'X-TC-Action': ACTION,
        'X-TC-Version': VERSION,
        'X-TC-Timestamp': timestamp,
        'X-TC-Region': REGION,
    };
    const method = 'POST';
    const canonicalHeaders = 'content-type:application/json\nhost:' + HOST + '\n';
    const signedHeaders = 'content-type;host';
    const hashedRequestPayload = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const canonicalRequest = method + '\n' + '/' + '\n' + '' + '\n' + canonicalHeaders + '\n' + signedHeaders + '\n' + hashedRequestPayload;
    const dateStr = new Date(timestamp * 1000).toISOString().slice(0, 10);
    const credentialScope = dateStr + '/' + SERVICE + '/tc3_request';
    const stringToSign = 'TC3-HMAC-SHA256\n' + timestamp + '\n' + credentialScope + '\n' + crypto.createHash('sha256').update(canonicalRequest).digest('hex');
    const kDate = crypto.createHmac('sha256', 'TC3' + secretKey).update(dateStr).digest();
    const kService = crypto.createHmac('sha256', kDate).update(SERVICE).digest();
    const kSigning = crypto.createHmac('sha256', kService).update('tc3_request').digest();
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
    headers['Authorization'] = 'TC3-HMAC-SHA256 Credential=' + secretId + '/' + credentialScope +
        ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;
    return headers;
}

async function callTencent(text, target) {
    const secretId = process.env.TMT_SECRET_ID;
    const secretKey = process.env.TMT_SECRET_KEY;
    if (!secretId || !secretKey) throw new Error('腾讯云密钥未配置（TMT_SECRET_ID / TMT_SECRET_KEY）');

    const timestamp = Math.floor(Date.now() / 1000);
    const payload = { SourceText: text.substring(0, 6000), Source: 'auto', Target: target, ProjectId: 0 };
    const headers = getSignature(secretId, secretKey, payload, timestamp);
    const response = await axios.post('https://' + HOST, payload, { headers });

    if (response.data && response.data.Response && response.data.Response.Error) {
        throw new Error(response.data.Response.Error.Message);
    }
    let targetText = (response.data && response.data.Response && response.data.Response.TargetText) || '';
    try {
        const json = JSON.parse(targetText);
        if (json.文本) targetText = json.文本;
        else if (json.text) targetText = json.text;
    } catch (e) { }
    return targetText;
}

/* ==================== 百度翻译开放平台 ====================
 * 申请：https://fanyi-api.baidu.com/  → 管理控制台 → 开发者信息
 * 免费额度：通用文本翻译 100 万字符/终身（标准版）
 * 限制：免费版 QPS = 1（每秒 1 次），所以下面做了串行节流
 * 文档：https://fanyi-api.baidu.com/doc/21
 */
const BAIDU_LANG = {
    'zh': 'zh', 'zh-CN': 'zh', 'zh-TW': 'cht', 'zh-HK': 'cht',
    'en': 'en', 'ja': 'jp', 'jp': 'jp', 'ko': 'kor', 'kor': 'kor',
    'fr': 'fra', 'de': 'de', 'es': 'spa', 'ru': 'ru', 'pt': 'pt',
    'it': 'it', 'ar': 'ara', 'th': 'th', 'vi': 'vie', 'nl': 'nl',
    'pl': 'pl', 'ro': 'rom', 'el': 'el', 'hu': 'hu', 'cs': 'cs',
    'sv': 'swe', 'da': 'dan', 'fi': 'fin', 'bg': 'bul', 'et': 'est',
    'he': 'heb', 'hi': 'hi', 'id': 'id', 'ms': 'may', 'sk': 'sk',
    'sl': 'slo', 'tr': 'tr', 'uk': 'ukr', 'fa': 'per'
};

/** 百度免费版限 QPS=1，节流统一由 route() 里的 throttle() 负责，这里不再重复等待 */

async function callBaidu(text, target) {
    const appid = process.env.BAIDU_APP_ID;
    const key = process.env.BAIDU_APP_KEY;
    if (!appid || !key) throw new Error('百度翻译密钥未配置（BAIDU_APP_ID / BAIDU_APP_KEY）');

    const to = BAIDU_LANG[String(target).toLowerCase()] || BAIDU_LANG[target] || 'en';
    const q = text.substring(0, 1900);          // 百度单次上限约 2000 字节
    const salt = String(Date.now()) + Math.floor(Math.random() * 1000);
    const sign = crypto.createHash('md5').update(appid + q + salt + key).digest('hex');

    const res = await axios.get('https://fanyi-api.baidu.com/api/trans/vip/translate', {
        params: { q, from: 'auto', to, appid, salt, sign },
        timeout: 20000
    });

    const d = res.data || {};
    if (d.error_code) {
        const hint = d.error_code === '54003' ? '（调用频率超限：把环境变量 BAIDU_QPS_MS 调大，如 2000）'
            : d.error_code === '54001' ? '（签名错误：检查 BAIDU_APP_ID / BAIDU_APP_KEY）'
                : d.error_code === '54004' ? '（账户余额不足）'
                    : '';
        throw new Error('百度翻译错误 ' + d.error_code + ': ' + (d.error_msg || '') + hint);
    }
    if (!Array.isArray(d.trans_result)) throw new Error('百度翻译返回格式异常');
    return d.trans_result.map(r => r.dst).join('\n');
}

/* ==================== DeepSeek 大模型翻译 ==================== */
const LANG_NAME = {
    'zh-CN': 'Chinese', 'zh': 'Chinese', 'en': 'English', 'ja': 'Japanese',
    'ko': 'Korean', 'fr': 'French', 'de': 'German', 'es': 'Spanish',
    'ru': 'Russian', 'pt': 'Portuguese', 'it': 'Italian', 'ar': 'Arabic',
    'th': 'Thai', 'vi': 'Vietnamese'
};

/** 所有引擎共用：必须原样保留的标记 */
const MARKER_RE = /\u27e6\s*\d+\s*\u27e7|\u27e6[PT]\d+\u27e7/g;

function countMarkers(s) {
    const m = String(s || '').match(MARKER_RE);
    return m ? m.length : 0;
}

/**
 * 校验译文里的标记是否与原文一致。
 * 这是防止「AI 擅自改写占位符导致排版/符号错乱」的关键一关。
 */
function markerReport(src, out) {
    const srcMarks = String(src || '').match(MARKER_RE) || [];
    const outMarks = String(out || '').match(MARKER_RE) || [];
    const missing = [];
    const used = new Array(outMarks.length).fill(false);
    for (const sm of srcMarks) {
        let found = -1;
        for (let i = 0; i < outMarks.length; i++) {
            if (!used[i] && outMarks[i] === sm) { found = i; break; }
        }
        if (found >= 0) used[found] = true;
        else missing.push(sm);
    }
    return { srcCount: srcMarks.length, outCount: outMarks.length, missing };
}

const SYSTEM_PROMPT_BASE = (langName) => `You are a professional academic translator. Translate the text into ${langName}.

CRITICAL RULES - the system WILL BREAK if you violate them:
1. The text contains segment markers like \u27e6\u200a12\u200b\u27e7...\u27e6\u200a12\u200b\u27e7. Every marker MUST appear in your output, with the SAME numbers, in the SAME order, and the SAME count. Never merge, split, renumber, translate or delete them.
2. The text also contains placeholders like \u27e6P0\u27e7, \u27e6P1\u27e7 (numbers, units, statistics, superscripts, citations) and \u27e6T0\u27e7 (glossary terms). Copy them EXACTLY, character for character, at the same position. Never translate or rewrite them.
3. The input has ONE paragraph per segment. Do not merge segments, do not add markdown headings, do not add bullet points, do not rewrite the structure. Output plain text only.
4. Keep academic register, terminology consistency and standard abbreviations (DNA, BMI, CI, OR, DFI...).
5. Output ONLY the translated text. No explanations, no notes, no markdown fences.`;

async function callDeepSeek(text, target, systemOverride) {
    const apiKey = process.env.DEEPSEEK_API_KEY;
    if (!apiKey) throw new Error('DeepSeek API Key 未配置（DEEPSEEK_API_KEY）');

    const langName = LANG_NAME[target] || target;
    const systemPrompt = systemOverride && String(systemOverride).trim()
        ? String(systemOverride)
        : SYSTEM_PROMPT_BASE(langName);

    const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
        body: JSON.stringify({
            model: 'deepseek-chat',
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: text }
            ],
            temperature: 0.1,
            max_tokens: 8000
        })
    });

    const data = await res.json();
    if (data.error) throw new Error('DeepSeek: ' + (data.error.message || JSON.stringify(data.error)));
    const out = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!out) throw new Error('DeepSeek 返回格式异常');
    return out;
}

/** 仅排版（保留给未来使用；当前前端已改为程序保版式，不再依赖它） */
async function callDeepSeekReformat(text, target) {
    return callDeepSeek(text, target,
        `You are a professional academic formatter. The text is already translated into ${LANG_NAME[target] || target}. Do NOT translate again, only clean up the structure minimally. ` +
        `Keep every \u27e6n\u27e7, \u27e6Pn\u27e7 and \u27e6Tn\u27e7 marker exactly as-is, same numbers and order. Output plain text only.`);
}

/* ==================== 引擎调度 ==================== */

/* ---------------------------------------------------------------------------
 * QPS 节流（腾讯云 TMT 免费/基础版限制 5 次/秒，超了会报
 *   "Your current request times equals to 5 in a second, which exceeds the..."
 * 逐段翻译模式下前端会连续发很多请求，所以必须在服务端排队，
 * 否则会出现"部分段落没翻译"的静默失败。
 * 不同引擎分别计时，避免互相拖累。
 * ------------------------------------------------------------------------- */
const TENCENT_QPS_MS = parseInt(process.env.TENCENT_QPS_MS || '260', 10);  // 1000/5 ≈ 200，留余量
const _lastCall = { tencent: 0, baidu: 0, deepseek: 0 };

async function throttle(engine) {
  const gap = engine === 'baidu'
    ? parseInt(process.env.BAIDU_QPS_MS || '1100', 10)
    : (engine === 'deepseek' ? 0 : TENCENT_QPS_MS);
  if (gap <= 0) return;
  const wait = (_lastCall[engine] || 0) + gap - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  _lastCall[engine] = Date.now();
}

async function route(engine, text, target, system) {
  await throttle(engine);
  switch (engine) {
    case 'deepseek': return await callDeepSeek(text, target, system);
    case 'reformat': return await callDeepSeekReformat(text, target);
    case 'baidu': return await callBaidu(text, target);
    case 'tencent':
    default: return await callTencent(text, target);
  }
}

/** 引擎失败时自动降级。
 * 真实故障（2026-11）：腾讯云当月免费额度用完，而下面这张链在 requested='tencent' 时
 * 只有 ['tencent'] 一项 → 直接返回"所有引擎均失败"，可百度与 DeepSeek 明明都是好的。
 * 现在改成"请求的引擎优先，其余全部兜底"，并在响应里明确告知实际用的是哪个引擎。 */
function fallbackChain(engine) {
    const all = ['deepseek', 'baidu', 'tencent'];   // AI 质量 > 免费额度大 > 兜底
    const chain = [engine];
    for (const e of all) if (e !== engine) chain.push(e);
    return chain;
}

/* ==================== 管理员鉴权（账号密码只放在云函数环境变量里） ====================
 * 为什么放这里：前端是公开的静态网页，把管理员密码写进 JS 等于把密码贴在墙上。
 * 放在云函数环境变量里（ADMIN_USER / ADMIN_PASS），前端只能"提交一次猜测"，
 * 猜错了就拒绝，密码本身永远不出现在浏览器里。
 * 需要的前端请求：{ "action": "adminLogin", "username": "...", "password": "..." }
 */
const ADMIN_TOKEN_TTL = parseInt(process.env.ADMIN_TOKEN_TTL || '7200', 10);   // 令牌有效期（秒）

function adminSecret() {
    return process.env.ADMIN_TOKEN_SECRET || process.env.ADMIN_PASS || '';
}

/* 令牌：HMAC(用户名|过期时间)，服务端与前端都不需要存会话 */
function signAdminToken(user, exp) {
    const secret = adminSecret();
    if (!secret) return '';
    return crypto.createHmac('sha256', secret).update(String(user) + '|' + exp).digest('hex');
}

function adminLogin(body) {
    const wantUser = process.env.ADMIN_USER || 'admin';
    const wantPass = process.env.ADMIN_PASS || '';
    if (!wantPass) {
        // 没配置就别开放登录，免得"空密码即管理员"
        return { code: -1, result: '云函数未设置管理员密码：请配置环境变量 ADMIN_PASS（可选 ADMIN_USER，默认 admin）', reason: 'not_configured' };
    }
    const user = String(body.username || '');
    const pass = String(body.password || '');
    // 先各自哈希再比较，长度固定，避免按长度/时序猜密码
    const a = crypto.createHash('sha256').update(user + '\u0000' + pass).digest();
    const b = crypto.createHash('sha256').update(wantUser + '\u0000' + wantPass).digest();
    if (!crypto.timingSafeEqual(a, b)) {
        return { code: 403, result: '账号或密码不正确', reason: 'bad_credentials' };
    }
    const exp = Math.floor(Date.now() / 1000) + ADMIN_TOKEN_TTL;
    return {
        code: 0,
        result: 'ok',
        username: wantUser,
        token: signAdminToken(wantUser, exp),
        exp: exp,
        ttl: ADMIN_TOKEN_TTL
    };
}

/* ==================== 云函数主入口 ==================== */
exports.main_handler = async (event, context) => {
    // 统一响应：带上 CORS 头，方便网页端（file:// 或 GitHub Pages）直接调用
    const CORS = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Content-Type': 'application/json; charset=utf-8'
    };
    const reply = (statusCode, obj) => ({ statusCode, headers: CORS, body: JSON.stringify(obj) });

    // 预检请求
    const method = (event.httpMethod || (event.requestContext && event.requestContext.httpMethod) || 'POST').toUpperCase();
    if (method === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };

    let body = event.body;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch (e) {
            return reply(400, { code: -1, result: '请求体不是有效的JSON' });
        }
    }
    body = body || {};

    // 管理员登录：账号密码只存在云函数环境变量里，前端拿不到
    if (body.action === 'adminLogin') {
        const r = adminLogin(body);
        console.log('[adminLogin] ' + (r.code === 0 ? '成功 ' : '失败 ') + (body.username || '(空)'));
        return reply(r.code === 0 ? 200 : (r.reason === 'bad_credentials' ? 401 : 400), r);
    }

    // 健康检查 / 前端的"测试连接"按钮（没有 text 时返回服务状态）
    const text = body.text || '';
    if (!text) {
        const has = {
            tencent: !!(process.env.TMT_SECRET_ID && process.env.TMT_SECRET_KEY),
            baidu: !!(process.env.BAIDU_APP_ID && process.env.BAIDU_APP_KEY),
            deepseek: !!process.env.DEEPSEEK_API_KEY
        };
        const ready = Object.keys(has).filter(k => has[k]);
        return reply(200, {
            code: 0,
            result: '服务正常。已配置引擎：' + (ready.length ? ready.join(', ') : '无'),
            engines: has,
            admin: !!process.env.ADMIN_PASS
        });
    }

    const target = body.target || 'zh';
    const requested = body.engine || process.env.DEFAULT_ENGINE || 'tencent';
    const system = body.system;

    const srcMarkers = countMarkers(text);
    const errors = [];

    for (const engine of fallbackChain(requested)) {
        try {
            let out = await route(engine, text, target, system);

            // 标记复核：占位符/分段标记不许丢（这是排版与符号的生命线）
            const rep = markerReport(text, out);
            if (rep.missing.length) {
                errors.push(`${engine} 丢失标记 ${rep.missing.length} 个（如 ${rep.missing.slice(0, 3).join(' ')}）`);
                continue;   // 换下一个引擎重试
            }
            if (srcMarkers > 0 && rep.srcCount !== rep.outCount) {
                errors.push(`${engine} 标记数量不一致（原 ${rep.srcCount} → 译 ${rep.outCount}）`);
                continue;
            }

            return reply(200, {
                code: 0,
                result: out,
                engine,
                requested,
                fellBack: engine !== requested,     // 前端据此提示"已自动改用 X"
                markers: { src: rep.srcCount, out: rep.outCount }
            });
        } catch (err) {
            errors.push(`${engine}: ${err.message}`);
            console.error(`[${engine}] 失败:`, err.message);
        }
    }

    return reply(500, { code: -1, result: '所有引擎均失败 → ' + errors.join(' | ') });
};
