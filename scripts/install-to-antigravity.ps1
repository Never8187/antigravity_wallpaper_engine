param(
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$PluginName = 'wallpaper-engine'
$SourceDir = Split-Path -Parent $PSScriptRoot
$PluginsRoot = Join-Path $env:USERPROFILE '.gemini\config\plugins'
$TargetDir = Join-Path $PluginsRoot $PluginName

if ($Uninstall) {
  Write-Host "正在从 Antigravity 卸载插件 $PluginName ..."
  try {
    & agy plugin disable $PluginName 2>$null | Out-Null
    & agy plugin uninstall $PluginName 2>$null | Out-Null
  } catch { }
  if (Test-Path $TargetDir) {
    Remove-Item -Recurse -Force $TargetDir
    Write-Host "已删除实体插件目录：$TargetDir"
  }
  Write-Host '卸载完成，请重载或重启 Antigravity 生效。'
  exit 0
}

Write-Host '1/4 校验源码插件包...'
& agy plugin validate --strict $SourceDir
if ($LASTEXITCODE -ne 0) {
  throw '插件校验失败，请检查 plugin.json 与 sidecar.json。'
}

Write-Host "2/4 部署实体文件到 $TargetDir ..."
if (-not (Test-Path $PluginsRoot)) {
  New-Item -ItemType Directory -Force -Path $PluginsRoot | Out-Null
}
if (Test-Path $TargetDir) {
  $item = Get-Item $TargetDir -Force
  if ($item.LinkType) {
    Remove-Item -Force $TargetDir
  }
}

# 使用 robocopy 同步完整插件内容（排除 tests 与临时日志）
$null = New-Item -ItemType Directory -Force -Path $TargetDir
& robocopy $SourceDir $TargetDir /MIR /XD tests .git /XF *.log *.tmp | Out-Null
$rc = $LASTEXITCODE
if ($rc -ge 8) {
  throw "robocopy 部署失败，退出码：$rc"
}

Write-Host '3/4 校验已部署目录并启用插件...'
& agy plugin validate --strict $TargetDir
if ($LASTEXITCODE -ne 0) {
  throw '目标目录插件校验失败。'
}

& agy plugin enable $PluginName
if ($LASTEXITCODE -ne 0) {
  Write-Warning 'agy plugin enable 返回非零状态，尝试先 import 再启用...'
  & agy plugin import $TargetDir 2>$null | Out-Null
  & agy plugin enable $PluginName
}

Write-Host "4/4 部署完成！插件位于：$TargetDir"
Write-Host '提示：若 Antigravity 正在运行，请重载窗口或点击右下角刷新 Sidecar 即可在辅助栏看到「Wallpaper Engine」。'
