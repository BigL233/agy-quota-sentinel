# 🛡️ AGY Quota Sentinel v3 (Multi-User Portal)

> 零第三方依赖 · 0 Token 消耗 · 0.01% 浮点高精度 · 多成员独立账号登录 + 管理员账号管理 + 网页自助绑定 AGY 账号

Google One AI Pro / Ultra 家庭组共享 Google Antigravity（AGY）额度池时，官方暂不提供按成员拆分的消费明细。

**AGY Quota Sentinel v3** 提供美观的独立 Web 监控控制台与多成员隔离后端：
- **账号密码登录 + 角色权限**：支持管理员（创建/删除成员账号）与普通成员登录，每个成员拥有完全隔离的 AGY 监控空间、专属探针 Token 与独立推送渠道。
- **成员网页自助绑定 AGY**：成员登录后直接在网页点击「生成 Google 官方登录链接」，通过官方 `agy login --no-browser` 完成授权，后端在独立沙箱 `HOME` 下自动开启 24h 0.01% 高精度浮点监控。
- **随身笔记本 0ms 生命周期探针**：Antigravity 全局 Hook 插件（`PreInvocation` / `PostInvocation` / `Stop`）+ VS Code 扩展（状态栏实时分账 + Tab/编辑器活跃监听），支持断网本地队列 `spool.jsonl` 校准时钟偏移自动补发核销。

---

## ✨ 核心特性

- **0 第三方依赖 & 0 Token 消耗**：基于 Node.js 22+ 原生模块（含内置 `node:sqlite` WAL 账本），无需 `npm install`，不转发任何大模型推理请求，仅调用官方 `agy usage --json`。
- **0.01% 浮点级灵敏度 + 单调低水位防抖**：彻底突破旧版 `1%` 整数盲区，同时自动屏蔽 Google 分布式配额缓存偶尔回弹造成的重复误报，支持跨 5 小时 / 周重置周期消耗识别。
- **二阶段弱网防误报引擎**：
  - 笔记本活跃租约（90s TTL）+ 极短结算缓冲（30s）；
  - 未认领掉额先进入 45s 待确认窗（`PENDING_VERIFY`），若期间收到笔记本断网补发的心跳则自动核销为 `💻 自用（弱网补发）`；超时无人认领则升级 `🚨 确认家庭组他人消耗` 并触发推送；
  - 开启 **「🛡️ 离机锁定」** 后跳过等待，掉额达到阈值立刻报警。
- **全平台推送与无黑框桌面告警**：支持 Discord、Telegram、Bark、飞书、钉钉、微信 Server酱、自定义 Webhook，以及 Windows 无黑框系统置顶弹窗 / 原生 Toast 通知。
- **VS Code 深度集成**：右下角状态栏实时显示精确剩余额度与 `我 X% · 他 Y%` 分账，一键开关离机锁定，并支持一键同步 Antigravity 全局 Hook 插件。

---

## 🏗️ 整体架构

```text
┌─────────────────────────────────────┐         ┌──────────────────────────────────────────┐
│  💻 随身工作笔记本 (VS Code / AGY)    │         │  🖥️ Ubuntu VPS / 常开主机 (24h 在线)      │
│                                     │         │                                          │
│  Antigravity 全局 Hook (0ms 非阻塞)  │  HTTPS  │  agy-sentinel.service (Node 22 + SQLite) │
│  + VS Code 扩展 (状态栏 + Tab 监听)  │ ──────► │   ├─ agy usage --json (0.01% 浮点精度)    │
│  + 断网本地队列 spool.jsonl 自动补发  │ Bearer  │   ├─ 二阶段弱网核销 + 单调低水位防抖       │
└─────────────────────────────────────┘  Token  │   └─ Web 控制台 + 手机多通道告警推送       │
                                                └──────────────────────────────────────────┘
```

---

## 📁 目录结构

```text
.
├── server/                 # 后端守护服务（SQLite 账本、浮点采集器、二阶段判定引擎、鉴权 API、Web 面板）
├── plugin/                 # Antigravity 原生全局插件（plugin.json + hooks.json + 0ms probe.mjs）
├── vscode-extension/       # VS Code 扩展（右下角状态栏、Tab/编辑心跳监听、一键同步 Hook）
├── deploy/                 # Ubuntu VPS 一键部署脚本、systemd 服务单元与 Caddy HTTPS 模板
├── scripts/                # Windows 无黑框启动、开机自启注册与单机全局警报测试脚本
└── test/                   # 基于 node --test 的端到端集成测试套件
```

---

## 🚀 快速部署

### 1. 服务端部署（推荐：Ubuntu 22.04 / 24.04 VPS）

```bash
git clone https://github.com/BigL233/agy-quota-sentinel.git
cd agy-quota-sentinel
sudo bash deploy/install-ubuntu.sh

# 首次无浏览器登录 Google Antigravity 账号
agy login --no-browser
sudo systemctl restart agy-sentinel
```

- 浏览器访问 `http://<你的VPS_IP>:8788`（生产环境推荐参考 [deploy/Caddyfile.example](./deploy/Caddyfile.example) 套一层 Caddy 自动签 HTTPS）。
- 首次启动会自动生成随机管理员密码并保存在 `data/.initial_admin_password`（也可通过环境变量 `ADMIN_PASSWORD` 指定）。用 `admin` 登录后即可在「👥 成员账号管理」为家庭组成员创建独立账号，成员登录后直接在「🔗 AGY 绑定与探针」绑定自己的 AGY 账号并配置推送。

> **Windows 常开主机部署**：安装 Node.js 22+ 与官方 `agy` CLI 后，运行 `scripts/start-console.bat` 或 `.\scripts\install-autostart.ps1` 注册无黑框开机后台任务。

### 2. 随身工作笔记本部署（Windows / VS Code）

1. **安装 Antigravity 全局 Hook 插件**：
   ```powershell
   .\plugin\install-plugin.ps1 -ServerUrl "http://<你的VPS_IP>:8788" -ApiToken "<你的API_TOKEN>"
   ```
   安装到 `~/.gemini/config/plugins/quota-sentinel-probe/`，支持 `agy plugin validate --strict` 严格校验。
2. **安装 VS Code 扩展（可选，推荐）**：
   - 将 `vscode-extension/` 复制到 `%USERPROFILE%\.vscode\extensions\agy-quota-sentinel.agy-quota-sentinel-vscode-2.0.0`（或使用 `npx @vscode/vsce package` 打包 `.vsix` 安装）；
   - 在 VS Code 设置中填入 `agyQuotaSentinel.serverUrl` 和 `agyQuotaSentinel.apiToken`，重载窗口即可在右下角看到实时额度与分账。

---

## 🧪 本地开发与测试

```bash
# 运行完整单元测试与双机闭环集成测试
npm test

# 启动 Demo 模拟模式（独立 SQLite，内置一键模拟掉额按钮）
npm run demo

# 单机实测 Windows/macOS/Linux 全局桌面警报
npm run verify-alert
```

---

## 📄 License

[MIT](./LICENSE)
