# Claude Mods

本项目提供 Claude Code 的行为与界面扩展。

## Language

### Telegram 与思考强度

**Telegram Router**：
识别 Telegram 消息所属任务、将消息转交任务负责人并返回答复的入口代理。

**日常任务**：
由 Telegram Router 创建、交给单个子代理直接完成的任务。

**JEV**：
按任务类型与难度设置每次模型请求思考强度的插件（仓库中的 `mods/jev`）。

**Jev**：
JEV 调用的任务判断服务，回答任务类型、难度等选择题。

**强度条**：
Claude Code 输入框正上方的一行，显示正在查看的对话（主对话，或从任务列表打开的子代理）所用的模型、思考强度的变化和设置强度的一方（JEV）。

## Relationships

Telegram Router 把每个日常任务交给一个子代理完成。JEV 设置主对话和子代理每一步的思考强度，强度条显示它的设置。
