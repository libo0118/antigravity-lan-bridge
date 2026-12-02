# agy-bridge（Antigravity LAN Bridge）

把本机 Antigravity 语言服务（`language_server`）包成可从手机或局域网访问的远程工作台（HTTP/WS + Sidecar 桌面面板）。

## 目录结构

```text
plugin/
  plugin.json                          Antigravity 插件清单
  sidecars/lan-bridge/sidecar.json     随 IDE 启动的常驻服务配置
  mcp_config.json                      MCP 工具面（bridge_status / bridge_threads）
  skills/antigravity-lan-bridge/       桥接排障说明
  bin/
    agy-bridge.js                      桥接服务端主体（Node.js，零外部插件依赖）
    powertools-bridge.js               独立会话遥测与费率刷新桥接
    powertools-builtin/                内置会话解析/上下文/费用/进度/子智能体模块（MIT）
    security.js                        PBKDF2、TOTP、Access Key 与路径安全校验
    timeline-v2.js                     V2 时间轴解析与增量流
    dsh-sessions.js                    DSH 只读会话查看器
    swarm-board.js                     Swarm 面板静态代理
    agy-bridge.cmd / .sh / .vbs        Windows / Linux 启动脚本
    tests/                             Node 内置单元测试（node --test）
  web/                                 Studio 远程前端、控制面板与兼容页面
```

## 常用命令

```bash
node bin/agy-bridge.js serve   --data <PLUGIN_DATA>
node bin/agy-bridge.js passwd  --data <PLUGIN_DATA> --user <username> --password '<password>'
node bin/agy-bridge.js config  --data <PLUGIN_DATA> set port 18888
node bin/agy-bridge.js key     --data <PLUGIN_DATA> create --label "readonly" --role readonly
node bin/agy-bridge.js totp    --data <PLUGIN_DATA> status
node bin/agy-bridge.js status  --data <PLUGIN_DATA>
node bin/agy-bridge.js mcp     --data <PLUGIN_DATA>
```

> 首次启动如未通过 `AGY_BRIDGE_INITIAL_USER` / `AGY_BRIDGE_INITIAL_PASSWORD` 预设凭据，将自动生成随机初始密码并写入 `<PLUGIN_DATA>/pair.txt`（首次登录成功后自动删除）。

## 运行测试

```bash
node --test bin/tests/*.test.js
```
