# NAS助手 v1.0.5 发布说明

> 发布日期：2026-12-04　·　适用：飞牛 fnOS ≥ 1.2.1102　·　架构：x86 / arm

## 安装包

| 平台 | 文件 | SHA256 |
|---|---|---|
| x86 | `shuaishuai_1.0.5_x86.fpk` | `7a3b9e655a3841e2463a43fecea1bb584e5b6c25f24b3aecfae836507b528719` |
| arm | `shuaishuai_1.0.5_arm.fpk` | `d069fdf174ac85dc9416cc00ec0b74b2b44971e54914acd7bb6c200e30021065` |

校验：`SHA256SUMS.txt` 与上表一致（自动更新会用该文件做完整性校验）。

## 签名

两个包均已用 fnOS 开发者证书签名（官方 `fnpack` 生成），包内包含：

- `META-INF/signature.json`（`algorithm: RSA-SHA256`）
- `META-INF/checksums.json`（18 个文件的 SHA256，已逐项核对一致）
- `META-INF/developer.crt`（证书，`CN=fnOS Development: dev_f8ab507a58 (3798405798)`，有效期至 2027-12-04）

签名打包命令（需先准备 `developer.key` / `developer.crt`，见 docs/quick-started 应用签名）：

```bash
node scripts/build-fnpack.mjs --platform both \
  --key  /path/to/developer.key \
  --cert /path/to/developer.crt
```

> `scripts/build-fpk.mjs` 仍保留，用于产出**未签名**包做本地快速测试；上架必须用上面的签名包。


## 新功能

- **端口占用**：列出所有监听端口与归属进程（进程名 / PID / 用户 / 监听地址），区分 TCP/UDP，
  标记「对外暴露」与常见高风险端口（445/3306/6379/9200…），支持搜索与筛选。
- **访问日志**：统计本应用访问（最近 2 小时滚动窗口）——总请求、独立 IP、状态分布、平均耗时、
  Top 接口、来源 UA，附可视化时间线；支持全屏大屏与自动刷新、一键清空。
- **设置内修改访问密码**：首次设置或修改；改后所有设备需重新登录（旧会话立即失效）。
- **天气自动识别本机城市**：优先公网 IP 定位，失败退回本机时区推断；可设 `SS_GEO_DISABLE=1` 关闭。

## 改进

- **全新极光蓝 LOGO**（透明底、多尺寸），替换应用中心图标与网页 logo。
- **界面扁平化**：去掉装饰性渐变/发光/重阴影，统一 1px 细边框 + 12px 圆角，浅色为主。
- 设备信息长值自适应（CPU 型号、IP 不再被截断）。
- 浅色主题下仪表盘文字对比度修正。
- 启动/切页不再残留「加载中…」占位。

## 修复

- 移动端抽屉底部不显示「关于」入口。
- **桌面网关下写操作全部报「跨站请求被拒绝」**：CSRF 改为「自定义头 + Sec-Fetch-Site + 网关放行」多层判定。
- 卸载勾选「删除数据」不生效（包名 `shuaishuai.nas` → 实际 `shuaishuai`）。
- 命令执行由 `/bin/sh -c` 拼接改为数组参数（去掉注入面）。
- 自动更新改为 SHA256 校验（校验不过即中止），构建产物附带 `SHA256SUMS.txt`。
- 版本号 / 文档 / 产物命名不一致。
- 天气源不可达时**回退上次成功数据**并标注时间；超时延长到 20s；新增第三备用源「中国天气网」（国内域名），并支持 `SS_WEATHER_URL` / `SS_WTTR_URL` 指定自建源；新增 `GET /api/monitor/weather/diag` 天气源自检接口。
- 安全防护：同一高危端口（IPv4/IPv6 双栈）被重复计数。
- 网络诊断：IPv6 地址在表格中被截断。

## 已知限制

- 访问日志只统计**本应用**入口，不含 fnOS 网关/反代的整机日志（后续 P2）。
- 签名证书有效期至 2027-12-04，到期需重新签发并重打签名包。
- SMART 读取仅 Linux；Docker 相关功能需容器环境具备权限。
- 天气、城市定位、版本检测会访问公开接口；其余功能完全本地。

## 升级 / 回滚

- **升级**：应用中心 → 手动安装 → 选择对应架构 fpk（覆盖安装，数据保留）。
- **回滚**：保留旧版本 fpk 重新安装即可；数据目录（`${TRIM_PKGVAR}`）不受影响。
- 若图标未刷新：属应用中心图标缓存，卸载旧版后重装可刷新。

## 发布步骤（GitHub）

```bash
# 1) 推代码
git add -A && git commit -m "release: v1.0.5"
git push origin main

# 2) 创建 Release 并上传三个资产
gh release create v1.0.5 \
  dist/shuaishuai_1.0.5_x86.fpk \
  dist/shuaishuai_1.0.5_arm.fpk \
  dist/SHA256SUMS.txt \
  --title "NAS助手 v1.0.5" --notes-file docs/RELEASE-1.0.5.md
```

> 注意：必须把 `SHA256SUMS.txt` 一起上传，否则应用内自动更新会因取不到校验和而中止。
