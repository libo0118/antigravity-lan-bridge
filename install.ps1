param(
  [switch]$Pull,
  [string]$Dest = (Join-Path $env:USERPROFILE '.gemini\config\plugins\antigravity-lan-bridge')
)

$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$SrcPlugin = Join-Path $RepoRoot 'plugin'

if ($Pull) {
  Write-Host '[install.ps1] Pulling latest changes from origin...'
  git -C $RepoRoot pull --ff-only
}

if (-not (Test-Path $SrcPlugin)) {
  throw "Source plugin directory not found: $SrcPlugin"
}

Write-Host "[install.ps1] Syncing plugin files to $Dest ..."
New-Item -ItemType Directory -Force -Path $Dest | Out-Null

$ExcludeDirs = @('data', 'node_modules')
Get-ChildItem -Path $SrcPlugin -Force | ForEach-Object {
  if ($ExcludeDirs -contains $_.Name) { return }
  if ($_.Name -like '*.bak*' -or $_.Name -eq 'HANDOFF-AI-CENTER.md' -or $_.Name -eq 'NGINX-EDGEONE.md') { return }
  $target = Join-Path $Dest $_.Name
  if ($_.PSIsContainer) {
    Copy-Item -Path $_.FullName -Destination $Dest -Recurse -Force
  } else {
    Copy-Item -Path $_.FullName -Destination $target -Force
  }
}

# Remove any excluded leftovers copied inside subdirectories
Get-ChildItem -Path $Dest -Recurse -Force -ErrorAction SilentlyContinue | Where-Object {
  $_.Name -like '*.bak*'
} | Remove-Item -Force -ErrorAction SilentlyContinue

$mcpConfig = @'
{
  "mcpServers": {
    "lan-bridge": {
      "command": "cmd.exe",
      "args": [
        "/c",
        "${PLUGIN_ROOT}\\bin\\agy-bridge.cmd",
        "mcp",
        "--data",
        "${PLUGIN_DATA}"
      ]
    }
  }
}
'@

$sidecarJson = @'
{
  "display_name": "Antigravity LAN 桥",
  "description": "随 Antigravity 启动的局域网远程工作台（HTTP/WS + 桌面控制面板）；支持手机查看完整时间轴与发送指令，端口与凭据在 ${PLUGIN_DATA} 管理",
  "command": "cmd.exe",
  "args": [
    "/c",
    "${PLUGIN_ROOT}\\bin\\agy-bridge.cmd",
    "serve",
    "--data",
    "${PLUGIN_DATA}"
  ],
  "restart_policy": "always",
  "has_web_ui": true,
  "ui_config": {
    "display_name": "LAN 远程桥",
    "views": [
      {
        "path": "/",
        "entrypoint": "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
        "title": "LAN 远程桥"
      }
    ]
  },
  "env": {
    "AGY_BRIDGE_HOST": "0.0.0.0",
    "AGY_BRIDGE_PORT": "18888",
    "AGY_BRIDGE_ALLOW_CIDRS": "192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,127.0.0.1/32"
  }
}
'@

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText((Join-Path $Dest 'mcp_config.json'), $mcpConfig + "`r`n", $utf8NoBom)
$sidecarDir = Join-Path $Dest 'sidecars\lan-bridge'
New-Item -ItemType Directory -Force -Path $sidecarDir | Out-Null
[System.IO.File]::WriteAllText((Join-Path $sidecarDir 'sidecar.json'), $sidecarJson + "`r`n", $utf8NoBom)

Write-Host '[install.ps1] Done. Runtime plugin_data directory was not modified.'
