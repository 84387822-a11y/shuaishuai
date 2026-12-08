# NAS助手 · 会话交接（新对话必读）

> 更新时间：2026-12-07。把这个文件或下面「可复制版」发给新对话，即可无缝接手。

## 一、项目

- 名称：**NAS助手**（飞牛 fnOS 本地运维工具箱，Web 应用）
- 工作目录：`C:\Users\lenovo\Desktop\shuaishuai-nas-main\shuaishuai-nas-main`
- 仓库：`github.com/84387822-a11y/shuaishuai-nas`
- 栈：Node.js 内置模块后端 + 原生 ES Module 前端，**零第三方依赖、无构建步骤**
- 当前版本：**1.1.1**

## 二、铁律（必须遵守，违反会返工）

1. **改代码前先建快照**：`_snapshots/snapshot-<版本>-<说明>-<时间>/`，把要改的文件拷进去。
2. **版本唯一来源 `package.json`**；改版本必须同步 `fpk/manifest`、`AGENTS.md`、`docs/HANDOFF.md`、`docs/OPENCODE.md`，然后 `node scripts/check-all.mjs` 必须 0 失败。
3. **打包必须签名**：
   - 私钥：`C:\Users\lenovo\Desktop\新建文件夹\developer.key`
   - 证书：`D:\Game\developer (1).crt`
   - 命令（先设环境变量，否则被安全软件拦）：
     ```powershell
     $ws='C:\Users\lenovo\Documents\deepseek-harness\default-workspace'
     $env:FNPACK="$ws\tools\fnpack.exe"; $env:FNPACK_WORKDIR="$ws\fnp-work"
     $env:APPDATA="$ws\fnp-appdata"; $env:TEMP="$ws\fnp-work\tmp"; $env:TMP=$env:TEMP
     node scripts/build-fnpack.mjs --platform both --key "<key>" --cert "<crt>"
     ```
4. 打包后必须：更新 `dist/SHA256SUMS.txt`（两行 fpk），并 `node scripts/verify-fpk.mjs` 校验 x86 + arm 两个包。
5. **改完必须问用户：要不要打包？要不要发布？** 不得擅自打包、不得擅自发布。
6. **发布前必须拿到明确许可**；**同一版本号不得改内容**（要改就升版本）。
7. 不 `npm install`、不加依赖；命令走数组参数、路径走 `resolveUserPath()`。

## 三、用户偏好（操作习惯）

- 回答**简洁直接**，别堆一长串选项；能一句话说清就一句话。
- **不喜欢反复升版本号**：能用 1.0.9 就 1.0.9。
- **不要自动生成/预填密码**，让用户自己设（可提供「随机生成」按钮，但必须用户主动点）。
- **应用中心是核心**：必须保证每个用户、所有应用都能装上。
- **做不到的功能直接删**，不要留「鸡肋」卡片或永远不可用的按钮。
- **非 root 是硬要求**（过审前提），需 root 的功能一律删除或改成降级提示。
- 模糊指令（如「撤回」）**先确认范围**，不要擅自扩大（曾误删 v1.0.9 Release 惹不满）。
- **打包/发布前**主动提醒我确认**致谢名单**（`THANKS.md`、`web/modules/about.js` 的 `THANKS_LIST`、Release 说明），别漏人。
- 以后**每次新增/调整应用**，都按 `AGENTS.md` 的「新增应用准入标准」走（官方直连优先、端口/密码/登录提示/进度面板等）。
- 换模型/换会话时，务必让用户带上本文件内容。

## 四、当前状态（2026-12-07 16:30）

| 项 | 状态 |
|---|---|
| 源码版本 | **1.0.9** |
| 本地 `dist/` 包 | 12/5 打的两个 1.0.9 包（**不含**最近的清理修复） |
| 未打包的改动 | ① IPTV 配置替换（ysp-live）② 系统清理逻辑修复 —— 都在源码里 |
| GitHub | **v1.0.9 已发布**（x86 `9efba4d0…`、arm `0326c177…`），内容落后于本地 |
| 开发者中心 | 仍是 **1.0.5**（因 root 被驳回），新版**未上传** |
| 商店截图 | `dist/store-screenshots/` 8 张 1920×1080 已合规；01/02/08 副标题是旧文案 |

## 五、尚未打包的改动（下次打包要包含）

1. **应用中心 IPTV（ysp-live）配置替换**：新增 `shm_size: 256mb`、`YSP_ZAP_DEBOUNCE=0`、`YSP_LINKS_PER_DEVICE=10`；`buildCompose` 支持 `shmSize` 字段。
2. **系统清理修复**：
   - 后端 `docker network ls -f dangling=true`、`docker volume ls -f dangling=true`（只列真悬空）
   - `measureTarget` 与扫描口径统一
   - 前端过滤 `size=0 && count=0` 的项（空项不渲染）
   - 前端分类按实际项重算（避免图例残留 0 B）

## 六、待办 / 已知问题

1. **IPTV 镜像只有 x86**：`wuenci514/ysp-live:latest` 官方清单只有 `linux/amd64`，**ARM 设备必然报 `no matching manifest for linux/arm64`**（与网络无关）。待做：应用卡片标「仅 x86」、ARM 上禁用一键部署并说明原因；或推动作者发 arm64。
2. **提审**：开发者中心删除 1.0.5 → 上传新包（x86 + arm）→ 填审核备注（已改包用户运行、移除需 root 功能、取消强制系统分区）。
3. **截图**：01（体检）/02（清理）/08（关于）副标题为旧文案，装新包后可重截替换。

## 七、关键结论（避免重复踩坑）

- **审核硬要求**：`config/privilege` 必须 `run-as=package`（非 root），仅按需 `join-groups: disk, docker`。
  `install_type=root` 含义是「安装到系统分区」，**与 run-as 无关**，已移除让用户自选位置。
- **已删除的需 root 功能**：结束进程、防火墙规则检测、失败登录统计、journald 清理、/var/log 清理、/tmp 清理、应用内自动安装更新（改为跳转 Releases）。
- **体检的「硬盘健康 SMART」已整体删除**（非 root 读不到，只会造成瞎报）。
- **病毒扫描曾实现后整体删除**：fnOS 未向第三方开放 ClamAV 命令行，功能不可用，留着会被审核判「无法正常工作的功能」。
- **应用中心部署**：后台 job + 轮询进度；镜像站优先、官方兜底；支持自定义加速地址；`PULL_TIMEOUT=120s`；以「本地已有镜像」为准；部署后 `docker inspect` 健康检查；部署前查所有声明端口与磁盘空间。
- **镜像地址规范**：目录里一律写官方地址（`ghcr.io/...` / `docker.io/...`），**不要写死镜像站前缀**。
- **发布事故教训**：曾擅自发布 v1.0.9/v1.0.10 并误删 v1.0.9 Release。之后一律「先问再发」。

## 八、常用命令

```powershell
# 校验
node scripts/check-all.mjs
node scripts/selftest.mjs

# 看包内真实内容（示例：确认某个字段进了包）
# 用 python tarfile 解 app.tgz 后读 server/routes/*.js

# 同步到发布副本并推送（发布前需用户许可）
$src='C:\Users\lenovo\Desktop\shuaishuai-nas-main\shuaishuai-nas-main'
$clone='C:\Users\lenovo\Documents\deepseek-harness\default-workspace\gh-release\shuaishuai-nas'
robocopy $src $clone /E /XD .git _snapshots dist var tools node_modules /XF *.log
cd $clone; git add -A
git -c user.name='NAS助手' -c user.email='noreply@users.noreply.github.com' commit -m "release: vX.Y.Z ..."
git push origin main
gh release create vX.Y.Z dist\*.fpk dist\SHA256SUMS.txt --title "..." --notes-file docs\RELEASE-X.Y.Z.md --latest
```

- GitHub 凭据：用户级环境变量 `GH_TOKEN`（`repo`+`workflow`）；直连偶发 `Connection was reset`，需重试。
- NAS：`192.168.1.154`，SSH 用户 `tongshuaishuai`；应用数据目录 `/vol1/@appdata/shuaishuai`。
