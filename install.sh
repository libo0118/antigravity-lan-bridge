#!/usr/bin/env bash
set -euo pipefail

PULL=0
DEST="${AGY_PLUGIN_DEST:-$HOME/.gemini/config/plugins/antigravity-lan-bridge}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pull) PULL=1; shift ;;
    --dest) DEST="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_PLUGIN="$REPO_ROOT/plugin"

if [[ "$PULL" -eq 1 ]]; then
  echo "[install.sh] Pulling latest changes from origin..."
  git -C "$REPO_ROOT" pull --ff-only
fi

if [[ ! -d "$SRC_PLUGIN" ]]; then
  echo "Source plugin directory not found: $SRC_PLUGIN" >&2
  exit 1
fi

echo "[install.sh] Syncing plugin files to $DEST ..."
mkdir -p "$DEST"
tar -C "$SRC_PLUGIN" \
  --exclude='data' \
  --exclude='node_modules' \
  --exclude='*.bak*' \
  --exclude='HANDOFF-AI-CENTER.md' \
  --exclude='NGINX-EDGEONE.md' \
  --exclude='bin/agy-bridge.cmd' \
  --exclude='bin/agy-bridge-hidden.vbs' \
  --exclude='mcp_config.json' \
  --exclude='sidecars/lan-bridge/sidecar.json' \
  -cf - . | tar -C "$DEST" -xf -

chmod +x "$DEST/bin/agy-bridge.sh" "$DEST/bin/agy-bridge.js"

cat > "$DEST/mcp_config.json" <<'JSON'
{
  "mcpServers": {
    "lan-bridge": {
      "command": "${PLUGIN_ROOT}/bin/agy-bridge.sh",
      "args": [
        "mcp",
        "--data",
        "${PLUGIN_DATA}"
      ]
    }
  }
}
JSON

mkdir -p "$DEST/sidecars/lan-bridge"
cat > "$DEST/sidecars/lan-bridge/sidecar.json" <<'JSON'
{
  "display_name": "Antigravity LAN 桥",
  "description": "随 Antigravity 启动的局域网远程工作台（HTTP/WS + 桌面控制面板）；支持手机查看完整时间轴与发送指令，端口与凭据在 ${PLUGIN_DATA} 管理",
  "command": "${PLUGIN_ROOT}/bin/agy-bridge.sh",
  "args": [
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
JSON

echo "[install.sh] Done. Runtime plugin_data directory was not modified."
