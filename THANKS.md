# 致谢名单（THANKS）

> 感谢每一位提交 BUG、提出建议、帮助测试的朋友。名单由每次发版手动维护，发布时同步到 Release 说明，并会自动出现在「关于 → 致谢」滚动字幕里。

## v1.0.6（本期新增）

- 🧊Cold blood🧊
- 指南针-
- 老胖超
- 定
- 网上飘
- lxl
- 渐行渐远

## 维护说明

- 每次发版新增感谢者时，在**当前版本小节**末尾追加一行昵称即可。
- 新增的昵称会同时：
  1. 显示在 App「关于 → 致谢」滚动字幕（需同步 `web/modules/about.js` 的 `THANKS_LIST`）
  2. 写进本次 Release 说明（`docs/RELEASE-<版本>.md`）的「致谢」章节
- 为避免忘记，建议发版时按下面顺序更新：
  1. 在 `THANKS.md` 本版本小节追加昵称
  2. 同步 `web/modules/about.js` 的 `THANKS_LIST`
  3. 在发布说明 `docs/RELEASE-<版本>.md` 写入致谢章节
  4. 重新打包 + 签名 + 推 Release
