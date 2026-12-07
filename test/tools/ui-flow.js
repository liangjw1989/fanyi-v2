/* ui-flow.js — 生成一份带"自动点按钮"驱动的页面，交给无头浏览器跑
 *
 * 为什么这么做：登录/注册/历史/后台都是 UI 交互，纯 Node 单测只能测函数，
 * 测不到"点一下按钮到底跳不跳视图、表单有没有绑上、事件监听有没有写错"。
 * 这里把一段 driver 脚本注入到 dist/index.html 末尾，浏览器里真跑一遍，
 * 结果写进 <pre id="uishow">，再用 ui-flow.ps1 抓出来。
 *
 * 用法：node test/tools/ui-flow.js   → test/out/ui-flow.html
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'dist', 'index.html');
const OUT = path.join(ROOT, 'test', 'out', 'ui-flow.html');

if (!fs.existsSync(SRC)) {
  console.error('找不到 dist/index.html，先运行 node build.js');
  process.exit(1);
}

const driver = `
<script>
(async function () {
  const out = [];
  const chk = function (name, cond, extra) {
    out.push((cond ? 'OK@@' : 'FAIL@@') + name + (extra ? ('  [' + extra + ']') : ''));
  };
  const $ = function (id) { return document.getElementById(id); };
  const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  const click = function (el) {
    if (!el) throw new Error('要点的元素不存在');
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  };
  const tab = function (view) { return document.querySelector('#tabbar [data-view="' + view + '"]'); };

  try {
    chk('初始停在翻译视图', $('view-translate').classList.contains('active'));
    chk('顶栏显示登录按钮', $('loginBtn').style.display !== 'none');

    click($('loginBtn'));
    await sleep(60);
    chk('点登录 → 进入「我的」', $('view-account').classList.contains('active'));
    chk('未登录时显示登录表单', !!$('authSubmit'));

    click($('authTabReg'));
    await sleep(60);
    chk('切到注册后多出确认密码', !!$('authPwd2'));
    $('authUser').value = 'tester1';
    $('authPwd').value = 'abc123';
    $('authPwd2').value = 'abc123';
    click($('authSubmit'));
    await sleep(700);
    chk('注册后顶栏显示用户名', $('userName').textContent === 'tester1', $('userName').textContent);
    chk('普通用户看不到管理后台入口', $('adminTab').hidden === true);

    click(tab('history'));
    await sleep(80);
    chk('历史视图可打开', $('view-history').classList.contains('active'));
    chk('无记录时给出空态提示', $('historyBody').textContent.indexOf('还没有记录') >= 0);

    /* 造一条记录（IIFE 里的 addRecord 取不到，直接写存储再切视图重绘）*/
    const rs = JSON.parse(localStorage.getItem('lingyi_records_v2') || '[]');
    rs.push({ username: 'tester1', type: 'translate', filename: 'demo.pdf', output: 'demo-中文.docx', engine: 'deepseek', fmt: 'docx', timestamp: Date.now() });
    rs.push({ username: 'tester1', type: 'convert', filename: 'demo.docx', output: 'demo.txt', engine: 'convert', fmt: 'txt', timestamp: Date.now() });
    localStorage.setItem('lingyi_records_v2', JSON.stringify(rs));
    click(tab('translate'));
    click(tab('history'));
    await sleep(100);
    chk('历史里能看到翻译记录', $('historyBody').textContent.indexOf('demo.pdf') >= 0);
    chk('历史里能看到转换记录', $('historyBody').textContent.indexOf('demo.docx') >= 0);
    $('historyFilter').value = 'convert';
    $('historyFilter').dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(60);
    chk('按类型筛选生效', $('historyBody').textContent.indexOf('demo.pdf') < 0 && $('historyBody').textContent.indexOf('demo.docx') >= 0);

    click(tab('account'));
    await sleep(80);
    click($('doLogout'));
    await sleep(120);
    chk('退出后回到翻译视图', $('view-translate').classList.contains('active'));
    chk('退出后登录按钮回来', $('loginBtn').style.display !== 'none');

    /* 管理员 */
    click($('loginBtn'));
    await sleep(80);
    click($('authTabLogin'));
    await sleep(60);
    $('authUser').value = 'admin';
    $('authPwd').value = 'A123666';
    click($('authSubmit'));
    await sleep(900);
    chk('管理员登录成功', $('userName').textContent === '管理员', $('userName').textContent);
    chk('管理员看到后台入口', $('adminTab').hidden === false);

    click(tab('admin'));
    await sleep(120);
    const ab = $('adminBody').textContent;
    chk('后台有注册用户统计', ab.indexOf('注册用户') >= 0);
    chk('后台有用户列表', ab.indexOf('用户列表') >= 0);
    chk('后台能看到 tester1', ab.indexOf('tester1') >= 0);
    chk('后台能看到使用记录', ab.indexOf('demo.pdf') >= 0);

    /* 转换页 */
    click(tab('convert'));
    await sleep(80);
    chk('转换视图可打开', $('view-convert').classList.contains('active'));
    chk('转换目标格式 5 项', $('convertTarget').options.length === 5, String($('convertTarget').options.length));

    /* 二维码（本地 file:// 打开时必须给出明确提示而不是画个假二维码）*/
    chk('二维码给出可访问地址或明示限制', ($('qrTip').textContent || '').length > 0, $('qrTip').textContent.slice(0, 40));
  } catch (e) {
    out.push('FAIL@@驱动脚本异常: ' + e.message);
  }

  const pre = document.createElement('pre');
  pre.id = 'uishow';
  pre.textContent = out.join('\\n');
  document.body.appendChild(pre);
})();
</script>
`;

const html = fs.readFileSync(SRC, 'utf8');
const at = html.lastIndexOf('</body>');
const injected = html.slice(0, at) + driver + '\n' + html.slice(at);
fs.mkdirSync(path.join(ROOT, 'test', 'out'), { recursive: true });
fs.writeFileSync(OUT, injected, 'utf8');
console.log('已生成 ' + path.relative(ROOT, OUT));
