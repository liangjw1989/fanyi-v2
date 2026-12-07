/* 检查应用页面：内联脚本语法、模块引用、DOM 依赖
 * 优先检查打包产物 dist/index.html（单文件版，模块已内联）；
 * 没有产物时再检查 app/index.html（模块版，依赖 ./src/*.js）。
 */
const fs = require('fs');
const path = require('path');

const DIST = path.join(__dirname, '..', 'dist', 'index.html');
const APP = path.join(__dirname, '..', 'app', 'index.html');
const useDist = fs.existsSync(DIST);
const target = useDist ? DIST : APP;
const html = fs.readFileSync(target, 'utf8');
console.log('检查文件: ' + path.relative(path.join(__dirname, '..'), target) + (useDist ? '（打包产物）' : '（源码）'));

const blocks = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
console.log('内联脚本块: ' + blocks.length + ' 个，共 ' + (blocks.reduce((a, b) => a + b.length, 0) / 1024).toFixed(0) + ' KB');
let ok = 0, bad = 0;
blocks.forEach((code, i) => {
  try { new Function(code); ok++; }
  catch (e) { bad++; console.log('  ✗ 第 ' + i + ' 块语法错误: ' + e.message); }
});
console.log('语法检查：通过 ' + ok + ' 个，失败 ' + bad + ' 个');

/* 必需模块是否都在（打包版看内联，源码版看 ./src/ 引用） */
const MODULES = ['core.js', 'layout.js', 'docx-extract.js', 'pdf-extract.js', 'render-html.js',
  'render-docx.js', 'render-pdf-overlay.js', 'pdf-font.js', 'render-pdf-inplace.js', 'glossary.js', 'diagnostics.js', 'tm.js', 'translate.js'];
const NAMES = ['LingyiCore', 'LingyiLayout', 'LingyiDocx', 'LingyiPdfExtract', 'LingyiRenderHtml',
  'LingyiRenderDocx', 'LingyiPdfOverlay', 'LingyiPdfFont', 'LingyiPdfInPlace', 'LingyiGlossary', 'LingyiDiagnostics', 'LingyiTM', 'LingyiTranslate'];
let missingModule = 0;
if (useDist) {
  NAMES.forEach((n, i) => {
    if (html.includes(n)) console.log('  ✓ 内联模块 ' + MODULES[i]);
    else { console.log('  ✗ 内联模块缺失 ' + MODULES[i] + '（' + n + '）'); missingModule++; }
  });
} else {
  const refs = [...html.matchAll(/src="\.\/([^"]+)"/g)].map(m => m[1]);
  for (const r of refs) {
    if (/^https?:/.test(r)) continue;
    const p = path.join(__dirname, '..', 'app', r);
    const exists = fs.existsSync(p);
    console.log('  ' + (exists ? '✓' : '✗') + ' ' + r + (exists ? '' : '  (缺失)'));
    if (!exists && r.startsWith('src/')) missingModule++;
  }
}

/* 第三方库：允许 CDN 兜底（离线时用 vendor/ 本地副本）
 * 注意：marked 已按需加载方案移除（不再使用），不要把已删掉的库留在这里，
 * 否则这项检查会永远报"未检测到兜底加载"。 */
const CDN_FALLBACKS = ['pdf.min.js', 'mammoth', 'docx', 'tesseract', 'qrcode'];
const hasFallback = CDN_FALLBACKS.every(c => html.includes(c));
console.log('第三方库加载方式: ' + (hasFallback ? '本地 vendor 优先 + CDN 兜底 ✓' : '未检测到兜底加载 ✗'));
if (!hasFallback) missingModule++;

/* 页面结构里"必须存在"的 id。
 * 2.9.0 起登录/历史改成独立页面（#view-account / #view-history），
 * 原来是弹窗（loginModal/historyModal），这里同步更新。 */
const ids = ['translateFileInput', 'translateUpload', 'translateFileList', 'completedList', 'toast',
  'tabbar', 'view-translate', 'view-convert', 'view-history', 'view-account', 'view-admin',
  'loginBtn', 'userChip', 'userName', 'userAvatar', 'adminTab',
  'accountBody', 'historyBody', 'adminBody',
  'convertFileInput', 'convertUpload', 'convertTarget', 'doConvertBtn', 'convertList',
  'qrSection', 'qrContainer', 'qrZoomModal', 'closeQrZoom', 'qrLargeContainer', 'copyLinkBtn',
  'toggleToolsBtn', 'toolsPanel', 'termsText', 'optProtectSymbols', 'optUseTM',
  'tmStats', 'tmExport', 'tmImport', 'tmClear', 'loadAcademicTerms',
  'apiUrlInput', 'saveApiBtn', 'testApiBtn', 'apiStatus',
  'exportDiagBtn', 'exportDiagTextBtn', 'diagStatus'];
const missing = ids.filter(id => !new RegExp('id="' + id + '"').test(html));
console.log('DOM id 检查：缺失 ' + (missing.length ? missing.join(', ') : '无'));

/* 反向检查：脚本里 $('xxx') 引用的 id 必须在 HTML 里存在 —— 这类笔误就是
 * "点按钮没反应 / ReferenceError" 的常见来源，静态查一遍比开浏览器猜快。 */
const scriptText = blocks.join('\n');
const used = new Set();
for (const m of scriptText.matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)) used.add(m[1]);
const dynamicIds = new Set(['toast']);
const dangling = [...used].filter(id => !dynamicIds.has(id) && !new RegExp('id="' + id + '"').test(html));
console.log('脚本引用的 DOM id：' + used.size + ' 个，找不到的 ' + (dangling.length ? dangling.join(', ') : '无'));
missing.push(...dangling);

/* 输出格式必须是"还没被砍掉"的那几种 */
const OUT_WHITELIST = ['docx', 'pdf-inplace', 'bilingual-stack', 'txt'];
const outBlock = /const OUT_FMT = \{([\s\S]*?)\};/.exec(html);
if (outBlock) {
  const keys = [...outBlock[1].matchAll(/^\s*'?([\w-]+)'?\s*:/gm)].map(m => m[1]);
  const extra = keys.filter(k => OUT_WHITELIST.indexOf(k) < 0);
  console.log('输出格式：' + keys.join(' / ') + (extra.length ? '  ← 多余：' + extra.join(',') : ' ✓'));
  if (extra.length) missing.push('多余输出格式 ' + extra.join(','));
} else {
  console.log('输出格式：未找到 OUT_FMT');
  missing.push('OUT_FMT');
}

process.exit(bad || missing.length || missingModule ? 1 : 0);

