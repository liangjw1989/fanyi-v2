# ui-flow.ps1 — 用无头 Edge 真跑一遍 UI 交互（登录/注册/历史/后台/转换）
#
# 用法：
#   node test/tools/ui-flow.js
#   powershell -ExecutionPolicy Bypass -File .\test\ui-flow.ps1
#
# 原理：ui-flow.js 把 driver 脚本注入 dist/index.html 生成 test/out/ui-flow.html；
# 无头浏览器渲染后，driver 把每条断言写成 OK@@ / FAIL@@ 行，这里抓出来汇总。

param(
  [string]$Page = '',
  [string]$Edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
)

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
if (-not $Page) { $Page = Join-Path $root 'test\out\ui-flow.html' }

if (-not (Test-Path -LiteralPath $Page)) { Write-Host "找不到页面: $Page （先跑 node test/tools/ui-flow.js）"; exit 2 }
if (-not (Test-Path -LiteralPath $Edge)) { Write-Host "找不到 Edge: $Edge"; exit 2 }

$work = Join-Path $env:TEMP ('lingyi-ui-' + (Get-Date -Format 'HHmmss'))
New-Item -ItemType Directory -Force -Path $work | Out-Null
$profile = Join-Path $work 'profile'
$log = Join-Path $work 'edge.log'
$dump = Join-Path $work 'dom.html'
$uri = 'file:///' + ($Page -replace '\\', '/')
Write-Host "加载: $uri" -ForegroundColor Cyan

& $Edge --headless=new --disable-gpu --no-sandbox --enable-logging=stderr --v=0 `
  --user-data-dir="$profile" --virtual-time-budget=12000 `
  --dump-dom "$uri" 2>$log 1>$dump | Out-Null

$dom = if (Test-Path $dump) { Get-Content -LiteralPath $dump -Raw -Encoding UTF8 } else { '' }

<#  只取 driver 写出的 <pre id="uishow"> 内容：
    直接把整页 DOM 拿去正则匹配会把 driver 的源码本身也匹配进来（源码里就有 OK@@ 字样） #>
$results = @()
$block = [regex]::Match($dom, 'id="uishow"[^>]*>([\s\S]*?)</pre>')
if ($block.Success) {
  foreach ($m in [regex]::Matches($block.Groups[1].Value, '(OK|FAIL)@@([^<\r\n]+)')) {
    $results += [pscustomobject]@{ Ok = ($m.Groups[1].Value -eq 'OK'); Text = $m.Groups[2].Value.Trim() }
  }
}

if (-not $results.Count) {
  Write-Host "`n没有抓到任何断言结果 —— 页面可能没跑起来。" -ForegroundColor Red
  if (Test-Path $log) {
    Select-String -LiteralPath $log -Pattern 'Uncaught|is not defined|TypeError|ReferenceError' -ErrorAction SilentlyContinue |
      Select-Object -First 10 | ForEach-Object { Write-Host ('  ' + $_.Line) }
  }
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  exit 1
}

$bad = 0
foreach ($r in $results) {
  if ($r.Ok) { Write-Host ("  OK   " + $r.Text) -ForegroundColor Green }
  else { Write-Host ("  失败 " + $r.Text) -ForegroundColor Red; $bad++ }
}

$errs = @()
if (Test-Path $log) {
  $errs = Select-String -LiteralPath $log -Pattern 'Uncaught|is not defined|TypeError|ReferenceError|SyntaxError' -ErrorAction SilentlyContinue |
    ForEach-Object { $_.Line } | Sort-Object -Unique
}
if ($errs.Count) {
  Write-Host "`n页面 JS 报错：" -ForegroundColor Red
  $errs | Select-Object -First 8 | ForEach-Object { Write-Host ('  ' + $_) }
  $bad += $errs.Count
}

Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
$total = $results.Count
if ($bad) { Write-Host "`nUI 交互测试失败（$bad / $total 项）" -ForegroundColor Red; exit 1 }
Write-Host "`nUI 交互测试通过（$total 项）✅" -ForegroundColor Cyan
exit 0
