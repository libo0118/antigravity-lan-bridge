---
name: antigravity-lan-bridge
description: 当用户想在手机上查看本机 Antigravity 会话、或要把一个会话分享到局域网时使用；也用于排查桥端口、配对码与登录失败。
---

# 反重力 LAN 桥

桥随 Antigravity 启动（插件 sidecar），默认监听 `0.0.0.0:18888`。

- 状态：`${PLUGIN_DATA}/runtime.json` 有 `{port,url,pid,startedAt}`
- 凭据：`${PLUGIN_DATA}/auth.json`（仅存 pbkdf2-sha256 哈希，明文密码只在首次生成的 `pair.txt` 与日志里出现一次）
- 配对：手机扫 `pair.txt` 里的二维码，或访问 `http://<PC-IP>:<port>/pair?code=XXXXXX`（5 分钟一次性）
- 排障：先看 `${PLUGIN_DATA}/sidecar.log`，再看 `runtime.json` 的端口是否被占用漂移
