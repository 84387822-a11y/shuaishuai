# AGENTS.md —— 给 AI 助手的项目规则（OpenCode 自动读取）

**NAS助手**（`shuaishuai-nas`）：面向飞牛 fnOS 的本地 Web 工具箱。后端 Node.js 内置模块，前端原生 ES Module，**零第三方依赖、无框架、无构建**。当前版本 **1.1.1**，仓库 `github.com/84387822-a11y/shuaishuai-nas`。

参考全文：`docs/HANDOFF.md`（项目全貌）、`docs/OPENCODE.md`（接入）、`docs/TASKS.md`（协作分工）。

## 先读
- `web/app.js` 定义导航模块；`web/modules/<id>.js` 导出 `render(root)`，注册后 `#/<id>` 访问。
- `server/routes/index.js` 自动加载 `routes/` 全部 `.js`，新增接口=新增路由文件。
- `README.md` 有环境变量与安全模型；`docs/fnos-packaging.md` 有 fpk 打包细节。

## 本仓库硬规则
1. **不要 `npm install` / 不要加第三方依赖**——保持零依赖（镜像与 fpk 都依赖这一点）。
2. **路径必须走 `server/lib/util.js` 的 `resolveUserPath()`**（realpath + 授权目录校验），不要绕过沙箱。
3. **不要手改 `dist/`**（打包产物，由 `build-fpk.mjs` 生成；`.gitignore` 已排除）。
4. **安装包 `.fpk` 不进仓库**，作为 GitHub Release 附件发布。
5. **版本唯一来源 `package.json`**；`fpk/manifest` 的 version 由打包注入。
6. **JSON 用 UTF-8 无 BOM** 写，否则读取函数（如天气配置）会失败。
7. **桌面网关模式（v1.0.4）**：fnOS 下走 unix socket（默认 `${TRIM_APPDEST}/app.sock`，`SS_SOCKET` 可覆盖）+ 网关前缀 `SS_BASE=/app/shuaishuai`，不再暴露 8620 端口；桌面打开为系统窗口内嵌。Docker / `npm start` 直连仍走 `SS_PORT`。`fpk/ui/config` 是 `type:iframe+gatewaySocket`，`fpk/manifest` 为 `os_min_version=1.2.1102`、`checkport=false`。**注意**：socket 建在应用 target 目录，若 app 用户（`shuaishuainas`）对该目录无写权限，会因权限失败而网关 Not Found——真机若见权限错误，需把 `run-as` 改为 `root` 并相应放开 verify 对 root 的检查。
8. 遵守 `docs/TASKS.md` 分工：**别和另一位 AI 同时改同一个文件**（当前分工：一人管 `server/`、一人管 `web/`）。

## 硬规则（重点）
- **每次改代码 / 功能，都要同步升级版本号，并重新生成安装包。** 不允许“改了代码但不升版本/不打安装包”。
- **测试阶段只构建、只交付 x86 安装包**（`node scripts/build-fpk.mjs` 默认即 x86）；**正式发版时**才追加 arm（`--platform both`）。
- **交付前必须自己先跑通**：`npm run check` + `npm test`（`scripts/selftest.mjs`）全绿才打包；不要把用户当第一轮测试。
- 涉及 fnOS 真机才有的行为（真实 `appcenter-cli`、应用包布局、网关路由），本地无法完全模拟：**一次攒成一批改动再交付**，并在交付说明里写清「哪些需要真机确认」。
- 「应用市场」（聚合第三方 fpk 源、命令行安装）已按用户要求删除，只保留「应用中心」；不要擅自加回。
- 是否**推送到 GitHub**：默认**先问用户**，确认后才推。不要擅自创建 Release/上传安装包。
- **打包/发布前必须提醒用户确认致谢名单**：同步 `THANKS.md`、`web/modules/about.js` 的 `THANKS_LIST` 与 Release 说明，避免漏人。

## 标准流程
```bash
npm run check   # 后端语法 + 前端 ESM + JSON + manifest + 生命周期脚本，必须 0 失败
npm test        # 端到端冒烟测试，必须全过
# 升版本 + 打包（测试阶段只打 x86）：
npm run release -- --bump patch --changelog "本次改动说明"
```
`release` 默认会升 `package.json` 版本 → 更新 `fpk/manifest` 的 version/changelog → 打包 x86（+ arm，可选）→ 校验。产物在 `dist/shuaishuai_<版本>_<arch>.fpk`。
**测试阶段只把 `dist/shuaishuai_<版本>_x86.fpk` 交给用户**；**推 GitHub 前先问用户**。

## 已知可做的（认领前先对照 TASKS.md）
- 天气接国内 API（和风/高德，需 key）作第三备用源。
- 加 GitHub Actions 自动打包。
- 把封面脚本移入仓库。

## 核心优先项：应用中心（长期最高优先级）

用户明确要求：**应用中心是核心优化部分，必须保证每个用户、所有预置应用都能成功安装部署。**
任何改动都不得降低这条要求，评审/自查时先看这一节。

1. **部署必须走「后台任务 + 前端轮询」**：不允许用一次性长请求（拉大镜像必然超时）。
   - 接口：`POST /api/apps/deploy` 立即返回 `jobId`，`GET /api/apps/deploy/status?job=<id>` 返回阶段/已用时/尝试记录。
2. **镜像源顺序：官方直连 → 之前实测可用的镜像站 → 其余镜像站**。官方失败才回镜像站兜底；近 10 分钟失败过的站跳过；自定义加速需按仓库类型匹配（ghcr / Docker Hub 不混用，避免把 ghcr 加速填到 docker hub 应用上）。
   - 禁止在目录里写死某个镜像站前缀；一律写官方镜像名，由拉取逻辑自动加前缀。
3. **每个预置应用必须满足**：
   - 镜像为官方地址，且镜像/标签真实存在；
   - 默认宿主端口不与 fnOS 自身服务冲突（80/443/53 等需特别小心）；
   - 必填参数用 `required: true` 标记，前后端都要校验；
   - **不得自动生成/预填密码**，由用户自己设置（可提供「随机生成」按钮，但必须是用户主动点）。
4. **部署后必须做健康检查**：`docker compose up` 返回 0 只代表容器被创建，
   还要 `docker inspect` 确认 `running` 且未在重启循环；异常时把 `docker logs --tail` 一并返回。
5. **失败必须可行动**：给出每个镜像源的尝试记录 + 具体原因 + 「重试部署」按钮 + 手动导入命令（`docker pull <镜像>`）。
6. **部署前预检**：Docker 可用性、**所有声明的宿主端口**是否被占用（给出建议端口）、磁盘剩余空间。
7. **新增应用准入标准（以后每加一个都照此）**：
   - 镜像为官方地址且真实存在（docker.io / ghcr.io，tag 可解析）；GHCR 应用标「仅 x86」并在 ARM 禁用；
   - **官方直连优先**：能直连官方的环境（手动 docker compose 能装都行）直接秒装，别让失效镜像站拖死；
   - 端口默认不与 fnOS 冲突（80/443/53 特别小心）；部署前探测 docker 可用、所有声明端口占用（自动给建议端口）、磁盘空间；
   - 必填参数 required 前后端校验；**不预填/不自动生成密码**，留空用户自己设（可随机生成按钮，需用户主动点）；
   - 装完必给「登录提示」（默认账号密码 / 首次注册 / 无需登录）；部署面板显示 阶段 / 已用时 / 镜像源尝试记录 / 失败原因 / 打开按钮；
   - 只读统计走 resolveUserPath 沙箱；`/vol*` 存储卷免授权只读；目录选择只读；
   - 新增必须跑 `node scripts/check-all.mjs` 与 `node scripts/selftest.mjs` 全绿才打包。
