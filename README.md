# Antigravity LAN Bridge

把本机 Antigravity 语言服务（`language_server`）封装为可从局域网或手机访问的远程工作台（HTTP/WS + Antigravity Sidecar 控制面板），内置零外部插件依赖的会话遥测与进度追踪引擎。

## 核心能力

- **跨平台远程工作台（Windows / Linux）**：支持桌面/移动端自适应布局（`/studio` 主界面、`/?classic` 兼容界面、`/dsh` 只读视图），基于 WebSocket V2 增量同步时间轴与子智能体流。
- **零外部插件依赖的完整会话遥测**：内置 `plugin/bin/powertools-builtin/` 解析引擎（无需安装 `agy-powertools`），实时提供：
  - 上下文窗口占比、10 类细分占用及 Orchestrator 多模型上下文
  - 实时吞吐（tok/s）、近期趋势火花线、TTFT 与模型/工具耗时
  - 任务进度条与步骤状态（`update_steps` / `task.md`）、工具调用轨迹与重试诊断
  - 按模型与缓存命中估算的 API 参考费用（支持标准/优惠计价、USD/CNY 自动及手动费率刷新）
  - 遥测弹窗内置设置面板（币种、计价模式、Token 单位、样式与模块开关，原子持久化到 `telemetry-settings.json`）
- **安全与访问控制**：PBKDF2-SHA256 口令认证、TOTP 二步验证、分权限 Access Key（`full` / `readonly`）、可信反代与回源密钥校验、工作区白名单沙箱。

## 快速安装与 GitHub 双端同步

克隆仓库后，在各端运行对应安装脚本即可将 `plugin/` 同步至本机 Antigravity 插件目录，并**自动生成当前 OS 专属的 `mcp_config.json` 与 `sidecar.json`**（不会覆盖 `~/.gemini/antigravity/plugin_data/antigravity-lan-bridge/` 中的密码、密钥与运行态配置）。

### Windows（PowerShell）

```powershell
git clone https://github.com/libo0118/antigravity-lan-bridge.git
cd antigravity-lan-bridge
.\install.ps1

# 后续从 GitHub 拉取最新更新并同步到本机插件目录：
.\install.ps1 -Pull
```

### Linux / macOS（Bash）

```bash
git clone https://github.com/libo0118/antigravity-lan-bridge.git
cd antigravity-lan-bridge
chmod +x install.sh
./install.sh

# 后续从 GitHub 拉取最新更新并同步到本机插件目录：
./install.sh --pull
```

## 常用 CLI 命令

```bash
# 启动服务（默认监听 0.0.0.0:18888）
node plugin/bin/agy-bridge.js serve --data ~/.gemini/antigravity/plugin_data/antigravity-lan-bridge

# 修改或初始化登录账号与密码
node plugin/bin/agy-bridge.js passwd --data <PLUGIN_DATA> --user <username> --password '<password>'

# 管理 Access Key 与 TOTP
node plugin/bin/agy-bridge.js key --data <PLUGIN_DATA> create --label "mobile-ro" --role readonly
node plugin/bin/agy-bridge.js totp --data <PLUGIN_DATA> status

# 查看运行状态
node plugin/bin/agy-bridge.js status --data <PLUGIN_DATA>
```

## 运行单元测试

需要 Node.js 22+（使用内置 `node:test` 与 `node:sqlite`）：

```bash
node --test plugin/bin/tests/*.test.js
```

## 开源许可与第三方归属

- 本项目采用 [MIT License](LICENSE) 发布。
- `plugin/bin/powertools-builtin/` 目录内置了来源自 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) 的 MIT 许可会话解析与计价模块，其原始许可声明保留于 `plugin/bin/powertools-builtin/LICENSE`。
