# Antigravity 哈基米（Windows 版）

面向 Windows 用户的 **Antigravity 桌面客户端独立增强装配工具**。

本工具以**官方安装目录严格只读**为前提，在本机自动复制并装配一个独立的增强副本（默认位于 `%LOCALAPPDATA%\Programs\antigravity-hakimi`），使用独立的用户配置与历史数据目录（`%APPDATA%\Antigravity Hakimi`），并将汉化、代理、上下文监控、Token 看板、多账号冷切换等增强能力原生融入应用设置中。

> [!WARNING]
> **免责声明（使用前请务必阅读）**
> - 本项目为**非官方个人开源构建工具**，与 Google 或 Antigravity 官方团队无任何关联、背书或合作关系。
> - 本仓库**不包含、不分发**任何官方 Antigravity 客户端二进制文件、安装包或解包源码；所有增强均在用户本机基于已安装的官方客户端实时装配。
> - 装配过程默认会对独立副本中的 `language_server.exe` 应用 6 字节账号资格检查补丁（原官方目录完好未改）。该补丁可能涉及潜在的服务条款（ToS）与账号风控风险，请由使用者自行评估并承担全部责任。

---

## 核心特性

- **官方安装只读 + 独立副本与数据隔离**
  - 永不修改本机官方 Antigravity 安装目录；
  - 增强副本运行在独立的 `profile` 与 `home` 目录（`%APPDATA%\Antigravity Hakimi`），历史对话、规则和配置互不干扰。
- **无黑框 HTTP 代理自动注入**
  - 在「哈基米设置 → 网络代理」中配置本地 HTTP 代理后，主进程启动时自动为 `language_server.exe` 注入代理环境变量，桌面图标直接启动、不再弹批处理黑框。
- **官方升级一键沿用同步**
  - 拦截官方静默覆盖，检测到官方客户端升至新版本后，先在本地预检注入锚点与补丁位点；若结构兼容，一键沿用现有增强并原子切换，旧副本自动保留备份（`.bak-*`）。
  - 默认对接开源仓库 `BillCai-AAA/antigravity-hakimi-windows`，可在「哈基米设置 → 更新」中开启只读 Release / Commit 更新查询，也可改为自有 Fork 或留空（留空则仅检查本地官方源）。
- **原生融合的中文界面与「哈基米设置」**
  - 开箱即用的全界面中文汉化与多档品牌标题（哈基米 / 反重力 / Antigravity / 隐藏），可随时切回官方英文；
  - 「哈基米设置」直接挂载在官方设置侧边栏中，自动跟随官方深/浅色主题与自定义主题色。
- **实时上下文监控与一键 `/compact`**
  - 实时展示当前会话的上下文占用比例、估算输出速率（tok/s）、缓存命中诊断与异常提示，并提供一键提交 `/compact` 压缩会话按钮。
- **多来源 Token 消耗看板**
  - 支持按来源（哈基米本机、官方客户端、Remote SSH 远端同步目录、自定义扩展目录）汇总 Token 消耗热力图、每日柱状图与各模型输出吞吐。
- **模型显示管理与全局快捷键**
  - 自由隐藏不常用模型并同步过滤快捷键循环；支持自定义快捷键切换上/下模型、调节思考档位（Effort）及 `Alt+Shift+1~5` 直达常用模型。
- **Windows DPAPI 多账号冷切换**
  - 使用 Windows 原生凭据管理器 + DPAPI（CurrentUser 加密域）加密保存多账号快照，冷切换时自动等待语言服务退出、留存加密回滚备份并做写入回读校验，保留全部界面设置与历史对话。
- **实用桌面工具与外观自定义**
  - **资源管理器定位**：在对话中的本地路径与文件链接旁显示定位按钮，并支持右键快速定位到文件所在文件夹；
  - **自定义应用图标**：支持选择本地 `.ico` 或 `.png` 替换窗口图标与桌面快捷方式图标；
  - **代码块一键运行（默认关闭）**：仅识别 Windows 本机常见脚本环境（PowerShell / CMD / Node / Python），限定 2,000 字符上限，执行前必须经由主进程系统原生弹窗 100% 完整展示全部代码并手动确认；正常执行完毕后立即自动销毁临时脚本，若手动强关终端窗口则会在下次启动时自动清理（清理过期阈值 15 分钟）。

---

## 环境要求

- **操作系统**：Windows 10 / 11（x64）
- **官方客户端**：已在本机安装官方 Antigravity（支持默认安装路径或通过注册表自动探测）
- **Node.js**：`>= 22.12.0`（推荐最新 LTS，可前往 https://nodejs.org 下载；由构建依赖 `@electron/asar` 要求）

---

## 3 步快速开始

1. **获取本仓库**
   ```powershell
   git clone https://github.com/BillCai-AAA/antigravity-hakimi-windows.git
   cd antigravity-hakimi-windows
   ```
   （或直接下载源码 ZIP 并解压到任意本地目录）
2. **双击运行 `update-hakimi.cmd`**
   - 首次运行会自动校验 Node.js 版本（`>= 22.12.0`），若尚未安装依赖会自动执行 `npm ci` / `npm install` 安装 `@electron/asar`；
   - 随后依次执行只读官方目录锚点检查、本地构建增强 `app.asar`、原子装配独立副本与生成桌面快捷方式。
3. **启动使用**
   - 双击桌面生成的 **「Antigravity 哈基米」** 快捷方式即可启动；
   - 点击应用左下角设置 → **「哈基米设置」** 即可按需配置中文界面、HTTP 代理、自定义图标与各项增强开关。

---

## 使用边界与常见问题

### 1. HTTP 代理支持范围
- 仅支持**无认证**的本地 HTTP 代理地址（例如 `http://127.0.0.1:7897`）；
- **不支持**带用户名/密码的代理地址，也**不支持** `https://` 或 `socks5://` 协议（校验会直接拒绝保存并保留原配置）。

### 2. 多账号冷切换与官方客户端的共用凭据说明
- Windows 平台下，多账号冷切换读写的是与本机官方 Antigravity **共用的 Windows 系统凭据管理器槽位**；
- 因此执行冷切换后，会同步切换本机官方客户端的当前登录账号（但绝不修改官方安装文件与历史对话）；
- **切换前请先关闭正在运行的官方 Antigravity 客户端**（程序在冷切换前也会自动检测官方 `Antigravity.exe` / `language_server.exe` 是否在运行，若检测到运行会主动拦截并提示先退出）；
- 多账号保险库使用 Windows DPAPI（`CurrentUser`）加密，保护边界为**当前 Windows 登录用户**（防止他人直接拷贝保险库文件到其他机器或系统账户下解密）。

### 3. 杀毒软件 / Windows Defender 拦截提示
- 装配独立副本时，工具默认会对副本内的 `language_server.exe` 打入 6 字节账号资格检查补丁，该文件的原厂数字签名会随之失效；
- 因此首次装配或运行时，Windows Defender 或第三方安全软件可能触发误报拦截，属正常现象（可将独立副本目录 `%LOCALAPPDATA%\Programs\antigravity-hakimi` 按需加入信任，官方原目录始终保持完整原厂签名）；
- 若官方未来版本修改了校验结构导致找不到补丁位点，工具会暂停并弹窗/终端提示确认，由你决定停止装配还是附加 `--allow-missing-gate` 照常安装（不打补丁）。

### 4. Remote SSH 远端窗口说明
- 在 Remote SSH 远端窗口中，界面中文、品牌标题、模型隐藏与快捷键会自动同步你的本机设置；
- 远端窗口处于**只读模式**：打开「哈基米设置」可查看状态说明，但修改全局配置、多账号操作、代码块本地运行、资源管理器定位、图标更改与更新同步仅允许在本地桌面窗口中执行，远端窗口也不会轮询本机会话日志。

### 5. 更新检查与 GitHub 仓库配置
- 默认配置为本开源仓库 `BillCai-AAA/antigravity-hakimi-windows`，点击「哈基米设置 → 更新 → 检查」时会同时预检本机官方新版兼容性并只读查询 GitHub 最新发布；
- 如你使用自有 Fork 或不希望访问 GitHub，可在 **「哈基米设置 → 更新 → GitHub 仓库（可选）」** 中修改为其他 `owner/repo` 或直接清空（清空后仅检查本地官方源）。

---

## 日常升级、故障回滚与一键卸载

### 日常升级
当官方 Antigravity 发布新版本后：
1. 先正常更新本机官方 Antigravity 客户端；
2. 退出哈基米副本后，双击仓库目录中的 `update-hakimi.cmd`（或在应用内 **「哈基米设置 → 更新 → 检查」** 触发一键同步）；
3. 命令行等价方式：
   ```powershell
   npm run check
   npm run build
   npm run install-copy
   ```

### 故障回滚
- 每次成功装配新版本时，旧版独立副本都会自动备份在同级目录下的 `antigravity-hakimi.bak-<时间戳>`；
- 若新版异常，退出哈基米后删除 `%LOCALAPPDATA%\Programs\antigravity-hakimi`，并将最近的 `.bak-*` 目录重命名回 `antigravity-hakimi` 即可立即恢复。

### 一键卸载
退出哈基米副本后，在仓库目录执行：
```powershell
node hakimi.js uninstall
# 或
npm run uninstall
```
- 卸载程序会严格校验受管标记（`.hakimi-managed`）与官方目录隔离守卫，安全移除独立副本目录、历史受管备份与桌面快捷方式 `Antigravity 哈基米.lnk`；
- **官方 Antigravity 安装目录不受任何影响**；
- **独立数据目录（`%APPDATA%\Antigravity Hakimi`）默认保留**（包含你的设置、历史对话与多账号加密保险库）；如需彻底清除，按终端提示手动删除该目录即可。

---

## 致谢与许可证

- 致谢 [cli117/antigravity-hakimi](https://github.com/cli117/antigravity-hakimi) 提供极具启发性的功能设计与产品思路；
- 致谢 [elviscjn-cjn/antigravity-context-viewer](https://github.com/elviscjn-cjn/antigravity-context-viewer) 提供 MIT 开源汉化词典与翻译引擎基础；
- 感谢 [@electron/asar](https://github.com/electron/asar) 提供稳定的 ASAR 解包与打包能力。

本项目采用 **MIT License** 开源，完整许可证与第三方版权声明请参见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
