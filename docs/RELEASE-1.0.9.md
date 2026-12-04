# NAS助手 v1.0.9 发版说明

## 安装包

| 平台 | 文件 | SHA256 |
|---|---|---|
| x86 | `shuaishuai_1.0.9_x86.fpk` | `4dd1447df28afa61576eb2098e71f4886976d4670914f5b719ad26616be6adfb` |
| arm | `shuaishuai_1.0.9_arm.fpk` | `ca4f79eb91904fcbb04060e9c10e9aab2c87b6ec503dfd97774def4299d719ac` |

两个包均用 fnOS 开发者证书签名（`CN=fnOS Development: dev_f8ab507a58`，有效期至 2027-12-04）。

## 本次修复（重点）：自动更新「装完不重启」

### 现象

在「关于 → 检查更新 → 立即更新」后，进度一直停在「正在安装」，版本号始终是旧的，看起来像卡死。

### 真正的根因（从真机日志确认）

安装日志显示：

```
[Info]Application [shuaishuai] is installed.
EXIT:0
```

**`appcenter-cli install-fpk` 其实已经成功、退出码 0、包已装在磁盘上。**
问题是：它**只替换文件，不会重启应用**。正在运行的服务进程依旧是旧版本，所以：

- `package.json` 版本没变 → 界面判定「未完成」
- 一直等到 3 分钟超时，提示「安装长时间没有完成」

（此前的判断「cgroup 杀子进程」只对了一半：安装确实跑完了，缺的是重启。）

### 修复

安装脚本在 `EXIT:0` 之后**自动执行 `appcenter-cli stop` + `start`**，让新版本真正生效：

```sh
appcenter-cli install-fpk <包>   # 安装
if code == 0:
  appcenter-cli stop shuaishuai  # 停止旧进程
  appcenter-cli start shuaishuai # 启动新版本
```

- 安装脚本跑在 `systemd-run` 的独立 unit 里，所以应用被 stop 不会连带杀掉脚本本身，能顺利接着 start
- 兜底路径（非 systemd-run）同样在安装成功后 stop/start
- **前端新增状态判断**：识别「已安装但未重启」，提示
  - 「安装完成，正在重启应用…」或
  - 「安装完成，但应用没有自动重启，请到应用中心停止再启动」

## 包含历史版本改动

**v1.0.8**：测速面板跟随主题（白天白底黑字 / 晚上黑底白字）、测速数值两位小数、流量计费开关默认关闭
**v1.0.7**：自动更新改用 `systemd-run` 独立 unit + 失败/超时时展开安装日志与手动安装命令
**v1.0.6**：导航「更多」可折叠、带宽测速重做（12 条国内线路/4 线程/去预热/避缓存）、测速实时显示 + 实际体验、流量计费、浅色白字修复、手机全屏监控竖排、致谢滚动字幕

## 升级说明

- 从 1.0.5 – 1.0.8 升级：直接覆盖安装，数据与设置保留
- **若当前是 1.0.8 且装完没重启**：到「应用中心 → NAS助手 → 停止 → 启动」即可生效
- 数据目录（fnOS）：`/usr/local/apps/@appdata/shuaishuai`
- 更新日志：`/usr/local/apps/@appdata/shuaishuai/update/install.log`

## 校验

```bash
sha256sum -c SHA256SUMS.txt
```

## 致谢

- 🧊Cold blood🧊
- 指南针-
- 老胖超
- 定
- 网上飘
- lxl
- 渐行渐远

完整名单见 [`THANKS.md`](../THANKS.md)。
