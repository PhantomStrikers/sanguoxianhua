<#
  从 MuMu 模拟器里的三国咸话 APP 取「答题用的 APP token」

  用法（在仓库根目录执行）：
    powershell -ExecutionPolicy Bypass -File tools/get-app-token.ps1
    powershell -ExecutionPolicy Bypass -File tools/get-app-token.ps1 -Adb "C:\Program Files\Netease\MuMu\nx_main\adb.exe" -Port 16384

  取到后有两种填法（sanguosha.js 会按 JWT 里的 alg 自动识别，不用改开关）：
    ① 只有模拟器 token（小程序 token 取不到了）：
         备注+++这儿放APP token
       脚本会用原生安卓头跑 api-xh + 活动签到，跳过论坛专属功能
    ② 还留着小程序 token：
         备注+++小程序token+++clientId+++这儿放APP token
       第 4 段专门给答题用

  注意：有效期以脚本最后打印的为准（一般 2~3 周），过期后接口会 401，
  重新跑一次本脚本更新 Secret 即可。
#>
param(
  [string]$Adb = "",
  [int]$Port = 16384,
  [string]$Package = "com.yoka.tablepark"
)

$ErrorActionPreference = "Continue"   # adb 会往 stderr 打进度，Stop 会误判为失败

function Find-Adb {
  if ($Adb -and (Test-Path $Adb)) { return $Adb }
  $candidates = @(
    "C:\Program Files\Netease\MuMu\nx_main\adb.exe",
    "C:\Program Files\Netease\MuMu\nx_device\15.0\shell\adb.exe",
    "C:\Program Files\Netease\MuMu\emulator\nemu\vmonitor\bin\adb_server.exe"
  )
  foreach ($c in $candidates) { if (Test-Path $c) { return $c } }
  $cmd = Get-Command adb -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  throw "找不到 adb.exe，请用 -Adb 参数指定路径"
}

$adbPath = Find-Adb
Write-Host "使用 adb: $adbPath"

& $adbPath connect "127.0.0.1:$Port" | Out-Null
$devices = (& $adbPath devices) -join "`n"
if ($devices -notmatch "127\.0\.0\.1:$Port\s+device") {
  throw "模拟器未连接（127.0.0.1:$Port）。请先启动 MuMu 并确认设置里的 ADB 端口。"
}

& $adbPath -s "127.0.0.1:$Port" root | Out-Null
Start-Sleep -Seconds 2

$tmp = Join-Path $env:TEMP "sgxh-userinfo.bin"
& $adbPath -s "127.0.0.1:$Port" pull "/data/data/$Package/files/mmkv/USER_INFO" $tmp 2>$null | Out-Null
if (-not (Test-Path $tmp)) { throw "拉取 USER_INFO 失败，确认模拟器已 root 且 APP 已登录" }

$bytes = [System.IO.File]::ReadAllBytes($tmp)
$text = [System.Text.Encoding]::GetEncoding("ISO-8859-1").GetString($bytes)
$match = [regex]::Match($text, 'eyJ[A-Za-z0-9_\-]{5,}\.[A-Za-z0-9_\-]{5,}\.[A-Za-z0-9_\-]{5,}')
if (-not $match.Success) { throw "USER_INFO 里没找到 JWT，确认 APP 已登录" }
$token = $match.Value

# 解出过期时间
$payloadB64 = $token.Split('.')[1].Replace('-', '+').Replace('_', '/')
switch ($payloadB64.Length % 4) { 2 { $payloadB64 += '==' } 3 { $payloadB64 += '=' } }
$payload = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payloadB64)) | ConvertFrom-Json
$exp = [DateTimeOffset]::FromUnixTimeSeconds([int64]$payload.exp).ToLocalTime()
$left = $exp - [DateTimeOffset]::Now

Remove-Item $tmp -Force -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "===== APP token =====" -ForegroundColor Green
Write-Host $token
Write-Host ""
Write-Host ("过期时间: {0}（剩余约 {1:N1} 小时）" -f $exp.ToString("yyyy-MM-dd HH:mm:ss"), $left.TotalHours)
if ($left.TotalHours -lt 6) { Write-Host "⚠️ 快过期了，请尽快更新 Secret" -ForegroundColor Yellow }
Write-Host ""
Write-Host "直接可用的 SGS_TOKENS 两种写法：" -ForegroundColor Cyan
Write-Host "  只要 APP 端:  备注+++$token"
Write-Host "  带小程序端:   备注+++小程序token+++clientId+++$token"
