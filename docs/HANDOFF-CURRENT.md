# NAS助手 · 会话交接记录（截至 2026-12-05 14:30）

> 用途：切到新会话时把本文件内容粘给新助手，即可恢复全部上下文。

## 1. 项目定位

- 产品：**NAS助手**，飞牛 fnOS 上的本地运维工具箱（Web 应用）。
- 仓库：`github.com/84387822-a11y/shuaishuai-nas`（公开，默认分支 `main`）。
- 本地工作目录：`C:\Users\lenovo\Desktop\shuaishuai-nas-main\shuaishuai-nas-main`
- 技术栈：Node.js 内置模块后端（无框架）+ 原生 ES Module 前端，**零第三方依赖、无构建步骤**。
- 发布用的 git 副本：`C:\Users\lenovo\Documents\deepseek-harness\default-workspace\gh-release\shuaishuai-nas`（用 robocopy 从桌面目录同步，再 git push）

## 2. 铁律（每次改代码必须遵守）

1. **改之前先建快照**：`_snapshots/snapshot-<版本>-<说明>-<时间>/`，把要改的文件复制进去。
2. **版本唯一来源是 `package.json`**；改版本必须同步：
   - `fpk/manifest` 的 `version`
   - `AGENTS.md`（当前版本）
   - `docs/HANDOFF.md`（当前版本 + 最后更新）
   - `docs/OPENCODE.md`（当前版本）
   - `node scripts/check-all.mjs` 会校验这几处一致，不一致直接失败。
3. **打包必须签名**（fnOS 应用中心要求可信签名，`--nosign` 不能上架）：
   ```
   node scripts/build-fnpack.mjs --platform both ^
     --key "C:\Users\lenovo\Desktop\新建文件夹\developer.key" ^
     --cert "D:\Game\developer (1).crt"
   ```
   需要环境变量指定 fnpack 与工作目录（见第 7 节）。
4. **打包后必须**：
   - 更新 `dist/SHA256SUMS.txt`（两行，`<sha256>  <文件名>`）
   - `node scripts/verify-fpk.mjs dist/shuaishuai_<版本>_x86.fpk` 与 `_arm.fpk` 均须通过
   - `node scripts/check-all.mjs`（0 失败）+ `node scripts/selftest.mjs`（29/29）
5. **不得以 root 运行**（应用中心硬性要求，详见第 6 节）：`fpk/config/privilege` 必须 `run-as: package`。
6. 命令执行一律数组参数（`run()` / `execFile`），不拼 shell 字符串；用户路径必须过 `resolveUserPath()`。

## 3. 当前状态（重要）

- 代码版本：**1.0.9**（已按审核意见整改为非 root）
- `fpk/config/privilege`：
  ```json
  { "defaults": { "run-as": "package" }, "username": "shuaishuai",
    "groupname": "shuaishuai", "join-groups": ["disk", "docker"] }
  ```
- `dist/` 当前产物（已签名）：
  | 文件 | SHA256 |
  |---|---|
  | `shuaishuai_1.0.9_x86.fpk` | `33e9085ef9645b2ab41baae4be480c6e79bee87df831dc773faffc4720241dd5` |
  | `shuaishuai_1.0.9_arm.fpk` | `01d7e7660d94599c4279ec08a498d09995d31b00bb6feec474bd725abb372773` |
- 开发者中心：应用 **NAS助手**，包名 `shuaishuai`，此前上传的是 **1.0.5**，**审核不通过**，原因：
  > Web 页面进程以 root 运行。请不要用 root 跑应用。
- 1.0.9 整改包已生成，**尚未上传开发者中心、尚未提审**。

## 4. GitHub 发布状态

- 现存 Release：v1.0.0 ~ **v1.0.8**（v1.0.8 为 Latest）
- **v1.0.9 / v1.0.10 两个 Release 被用户手动删除**（因为当时自动更新有问题）
- 本地 git 副本 HEAD 为 `2076f17`（内容对应 1.0.10 基线），与 `origin/main` 同步
- 但**桌面工作目录现在的内容是 1.0.9 + 非 root 整改**，比 clone 新 → 若要发布 GitHub，需先 robocopy 同步 clone 再提交推送

## 5. 已完成的功能改动（相对最初 1.0.4）

1. 全新极光蓝 LOGO + 界面扁平化（设计系统 v2）
2. 新增「端口占用」页（监听端口、归属进程、对外暴露、高危端口）
3. 新增「访问日志」大屏（2 小时窗口、时间线、Top 接口、全屏 kiosk）
4. 设置内可改访问密码（会话失效需重登）
5. 天气自动识别城市（公网 IP 定位 → 时区兜底），三源兜底（Open-Meteo → wttr.in → 中国天气网），失败回退上次数据
6. 导航「更多」分组可折叠（记忆展开状态）
7. 带宽测速重做：12 条国内 CDN 线路、4 线程、剔除预热、随机 Range 避缓存
8. 测速**实时显示**（指针/曲线实时动）+ 换算 `≈ xx MB/s` + 阶段提示
9. 测速「实际体验」：4K 电影 60GB 多久下完、上传 1GB 多久；测完上行置顶标「最终」
10. 测速面板**跟随主题**（白天白底黑字 / 晚上黑底白字），数值两位小数
11. 流量计费：按天采样 `/proc/net/dev`、单价与免费额度估费、**总开关默认关闭**（关闭真正停定时器）
12. 关于页：版本卡置顶醒目 + 致谢滚动字幕（手动维护名单）+ QQ群反馈（留言板已删）
13. 修复：移动端「关于」入口、加载占位、浅色天气看不清、设备信息截断、网关下 CSRF 误拦、高危端口重复、IPv6 截断、手机全屏监控横排
14. 自动更新：`systemd-run` 独立 unit 脱离 cgroup + 安装成功后 `appcenter-cli stop/start` + 失败时展开日志
15. 一键部署/容器启停的前端超时修复（20s → 6min / 90s）
16. **非 root 整改**（当前 1.0.9 的核心变更）

## 6. 关键 diagnosis 记录（避免重复踩坑）

### 6.1 自动更新「卡在正在安装」
- 真机日志证明：`[Info]Application [shuaishuai] is installed.` + `EXIT:0` → **安装其实成功**。
- 根因：`appcenter-cli install-fpk` 只替换文件、**不重启应用**，运行中仍是旧版本，界面版本号不变 → 等到 3 分钟超时显示「未完成」。
- 已做：安装脚本在 `EXIT:0` 后自动 `appcenter-cli stop shuaishuai` + `start shuaishuai`；前端识别 `installed` 状态并提示「已安装，正在重启 / 请手动重启」。
- **注意**：自动更新执行的是「当前运行版本」的代码，所以修复需要先手动装上带修复的版本，之后才能验证。
- **降权后此功能不可用**：`appcenter-cli` 需要 root。

### 6.2 审核驳回 root
- 官方 FAQ（https://developer.fnnas.com/docs/faq/）明确：配置 `run-as=root` 或 Web 服务长期以 root 运行的应用**不能上架**。
- 已整改：`run-as: package` + `join-groups: ["disk","docker"]`。
- `verify-fpk.mjs` 已改为 **root 直接判失败**。

### 6.3 降权后的能力影响（已确认）
| 功能 | 影响 |
|---|---|
| 自动更新 | 🔴 不可用（需 root） |
| 结束进程 | 🔴 只能结束本应用自己的进程 |
| 防火墙检测 | 🔴 非 root 读不到 iptables |
| 失败登录(lastb) | 🔴 需 root 读 /var/log/btmp |
| journalctl 清理 | 🔴 非 root 不能清理系统日志 |
| SMART 详细指标 | 🟡 disk 组可读部分 SATA，NVMe 可能仍无权 |
| 端口占用的进程名 | 🟡 `ss -p` 对他人进程显示 `-` |
| Docker 管理 / 一键部署 | 🟢 靠 docker 组，正常 |
| 体检/监控/访问日志/流量计费 | 🟢 只读采集，不受影响 |

### 6.4 一键部署「请求超时」
- 已修：前端 deploy 超时 20s → **6 分钟**；容器启停 20s → **90 秒**。
- **但用户反馈仍然部署失败**，尚未拿到具体错误。

## 7. 环境与工具（本机）

- 签名私钥：`C:\Users\lenovo\Desktop\新建文件夹\developer.key`（RSA2048）
- 开发者证书：`D:\Game\developer (1).crt`（CN=fnOS Development: dev_f8ab507a58，有效期至 2027-12-04）
- 官方 fnpack：`C:\Users\lenovo\Documents\deepseek-harness\default-workspace\tools\fnpack.exe`
- 打包需要的环境变量（否则 fnpack 会因火绒/权限失败）：
  ```powershell
  $ws='C:\Users\lenovo\Documents\deepseek-harness\default-workspace'
  $env:FNPACK="$ws\tools\fnpack.exe"
  $env:FNPACK_WORKDIR="$ws\fnp-work"
  $env:APPDATA="$ws\fnp-appdata"
  $env:TEMP="$ws\fnp-work\tmp"; $env:TMP=$env:TEMP
  ```
- **火绒/联想安全会拦截未签名 fnpack 写 AppData/Temp**，已通过把工作目录指到 `default-workspace` 绕开。
- GitHub 凭据：用户级环境变量 `GH_TOKEN`（`repo`+`workflow` 权限）；`git push` 直连 github.com 偶发 `Connection was reset`，可重试或用 `gh`。
- fnOS 设备：`192.168.1.154`，SSH 用户 `tongshuaishuai`
- 应用真实数据目录（fnOS）：**`/usr/local/apps/@appdata/shuaishuai`**
- 更新日志：`/usr/local/apps/@appdata/shuaishuai/update/install.log`

## 8. 待办（优先级从高到低）

1. **【阻塞提审】确认一键部署失败的具体错误**
   - 现象：应用中心 → LibreTV → 一键部署，仍失败。
   - 已知：LibreTV 镜像 `ghcr.io/librespark/libretv:latest`，**ghcr.io 国内基本拉不动**，这是最可能原因。
   - 需要：弹窗里「docker compose 输出」代码块内容，或后端返回的 `detail`；或 NAS 上执行
     `docker pull ghcr.io/librespark/libretv:latest` 看真实报错。
   - 修复方向：为 ghcr 增加可用的国内加速源；或改为部署时提示「需先手动导入镜像」；或换可拉取的镜像。
2. **上传 1.0.9 到开发者中心重新提审**
   - 先删掉被驳回的 1.0.5，上传 `shuaishuai_1.0.9_x86.fpk` / `_arm.fpk`
   - 审核说明补充：「已按审核意见整改，应用改为以独立包用户 shuaishuai 运行，不再使用 root，仅加入 disk/docker 附加组」
   - 提审前**务必先在 NAS 上手动安装 1.0.9，确认能正常启动**（包用户下 target 目录必须可写，否则网关 socket 建不出来）
3. **GitHub 是否发布 1.0.9**（用户尚未决定；发布需先同步 clone）
4. 可选：给「关于」页加一段权限说明，列出降权后受影响的功能

## 9. 常用命令

```powershell
# 检查
node scripts/check-all.mjs
node scripts/selftest.mjs

# 打包（签名，双架构）
node scripts/build-fnpack.mjs --platform both --key "<key>" --cert "<crt>"

# 校验
node scripts/verify-fpk.mjs dist\shuaishuai_1.0.9_x86.fpk
node scripts/verify-fpk.mjs dist\shuaishuai_1.0.9_arm.fpk

# 发布 GitHub（同步副本后）
robocopy "<桌面目录>" "<clone目录>" /E /XD .git _snapshots dist var tools node_modules /XF *.log
cd "<clone目录>"; git add -A; git commit -m "release: vX.Y.Z ..."; git push origin main
gh release create vX.Y.Z dist\shuaishuai_X.Y.Z_x86.fpk dist\shuaishuai_X.Y.Z_arm.fpk dist\SHA256SUMS.txt --title "..." --notes-file docs\RELEASE-X.Y.Z.md --latest
```
