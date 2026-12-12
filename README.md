# XR Console

专为闲置 **iPhone XR（横屏 `896 × 414`）** 打造的哑光硬件风格个人 AI 与群晖 NAS 常驻控制台。  
采用 **Node.js >= 18 ESM 零外部依赖**架构，坚持 **零假数据** 原则：未连接 DSM 或未同步 Gemini 时诚实展示 `未连 DSM · 本机`、`未同步`、`暂无待办`、`当前无运行中的 AI 任务`。

---

## 核心特性

- **Braun / Teenage Engineering 哑光硬件仪表盘**：`#0a0a0a` / `#111111` 哑光深灰、`1px` 发丝线分割、`#ff5c00` 唯一主强调色、`tabular-nums` 等宽数字，严格适配 `896 × 414` 横屏零外层滚动。
- **群晖 Synology DSM 实测采集**：支持 HTTP `5000` 与自签名 HTTPS `5001`，自动发现 `SYNO.API.Info`，采集机型、温度、CPU、内存、网络速率、存储卷及 Container Manager 容器；DSM 不可达时自动回退本机真实指标并显示明确报错。
- **诚实 Gemini AI Pro 额度追踪**：默认仅包含 `gemini-pro` 订阅；支持 iOS 快捷指令 `app_open` 90 秒防抖打卡、文案/数值校准以及 `gemini-2.5-flash` 截图 OCR 识别余量。
- **实时 AI 负载与任务确认**：扫描本机/容器 AI 进程、Ollama、ComfyUI 与 `~/.gemini` 活跃度，支持外部脚本（`scripts/push-task.mjs`）上报任务并等待 XR 端确认。
- **密钥安全**：群晖密码与 `GEMINI_API_KEY` 仅保存于 `data/secrets.json`（`0600` 权限）或环境变量，`GET /api/bootstrap` 绝不返回明文。

---

## 快速启动

### 1. 本机运行（macOS / Linux / Windows）

```bash
git clone https://github.com/fr47cwp6kj-dotcom/xr-console.git
cd xr-console
chmod +x start.sh
./start.sh
```

Windows 用户双击或执行 `start.bat`。默认监听 `http://0.0.0.0:3847`。

### 2. 群晖 Container Manager (Docker) 部署

```bash
git clone https://github.com/fr47cwp6kj-dotcom/xr-console.git
cd xr-console
docker compose up -d --build
```

部署后在局域网浏览器访问 `http://<群晖IP>:3847`，进入右上角 **「设置」** 标签页填写群晖 DSM 地址、监控账号、密码及 `GEMINI_API_KEY`（也可直接在 `docker-compose.yml` 中配置环境变量）。

---

## 群晖 DSM 监控账号建议

1. 在群晖 DSM「控制面板 → 用户与群组」新建只读/监控专用账号（例如 `xr_monitor`），**不要开启 2FA 双重验证**（若开启 2FA，API 登录将返回 `403`）。
2. 在 XR Console「设置」页填入地址（如 `http://192.168.1.100:5000` 或 `https://192.168.1.100:5001`），勾选「允许自签名证书」，点击 **「测试连接」** 验证通过后保存。

---

## 实时 Gemini 额度同步（两条路线均已内置）

### 路线 1：Chrome / Edge 浏览器扩展（同步 `gemini.google.com/usage` 消费级订阅额度）
1. 打开 Chrome 或 Edge 扩展管理页（`chrome://extensions`），开启右上角 **「开发者模式」**。
2. 点击 **「加载已解压的扩展程序」**，选择项目内的 `browser-extension/` 目录。
3. 点击浏览器工具栏扩展图标，填入 XR Console 地址（如 `http://192.168.1.100:3847`）并保存；打开 `https://gemini.google.com/usage` 后，扩展会自动每 5 分钟或手动将 5 小时 / 每周额度百分比与重置时间推送至 XR Console（状态显示为 `扩展实时`）。

### 路线 2：Gemini CLI / Antigravity OAuth 实时配额（同步开发端模型配额）
- 若运行 `xr-console` 的机器已登录 Gemini CLI / Antigravity（存在 `~/.gemini/oauth_creds.json`），服务端会自动调用 `cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota` 实时拉取各模型剩余百分比，无需额外配置；若在群晖 Docker 中运行，可在 `docker-compose.yml` 中取消挂载 `oauth_creds.json` 的注释。

---

## iPhone 快捷指令自动化（Gemini App 同步与截图 OCR）

### 方案 A：打开 Gemini App 自动记次（90 秒防抖）

1. 在主力 iPhone「快捷指令」App 中创建 **「自动化」→「App」→「打开 Gemini 时」**（选择立即运行）。
2. 添加操作 **「获取 URL 内容」**：
   - URL：`http://<XR-Console-IP>:3847/api/gemini/signal`
   - 方法：`POST`
   - 请求体（JSON）：`{"event":"app_open"}`

### 方案 B：截图直传 OCR 测余量（需配置 `GEMINI_API_KEY`）

1. 创建快捷指令，接收共享表单图片或截取当前屏幕。
2. 添加操作 **「获取 URL 内容」**：
   - URL：`http://<XR-Console-IP>:3847/api/gemini/screenshot`
   - 方法：`POST`
   - 请求头：`Content-Type: image/jpeg`（或 `image/png`）
   - 请求体：**文件**（直接传入图片变量，上限 8MB）

---

## iPhone XR 横屏常驻与电池保护建议

1. 使用 Safari 打开 `http://<XR-Console-IP>:3847`，点击底部分享图标 → **「添加到主屏幕」**，即可以全屏 PWA 模式（`standalone` + `landscape`）启动。
2. iPhone XR 采用 **LCD 屏幕**，无 OLED 烧屏风险；顶栏内置 `100% / 75% / 45%` 调光与 `常亮` 提示。
3. 长期插电放置建议搭配智能插座定时充放（例如保持电量在 `40%–80%` 区间）并开启 iOS「优化电池充电」。
