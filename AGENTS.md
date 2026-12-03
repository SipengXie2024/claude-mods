# claude-mods 工作约定

## mod 登记的工具

- 用 `$.tool.register` 登记的工具里，只为界面显示而设的参数（调用行的标题、用途说明、卡片或通知上的文字）一律放进 `inputSchema` 的 `required`。参数说明写清楚要填什么、显示在哪里，例如 `magpie-code-mode` 的 `description`、`tg-router` 的 `title` 与 `ack`。原因：模型经常跳过可选参数。`magpie-code-mode` 的 `description` 原来是可选参数，经 magpie 的 Opus 5.5 有 51% 的调用没填，界面只能显示代码第一行（数据见 `.planning/findings.md` 2026-12-03 条）。
