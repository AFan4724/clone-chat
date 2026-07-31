---
name: import-chat-history
description: 将任意聊天软件导出、HTML、JSON、CSV、TXT 或数据库转换并导入为本项目的标准人物聊天历史。用户要求导入、迁移、接入或解析聊天记录，且来源没有现成公开适配器时使用。
---

# 导入聊天历史

把来源解析限制在一次性适配阶段；项目运行核心只接收标准事件。

## 工作流

1. 读取 [标准事件协议](references/event-schema.md)，再抽样检查用户的导出文件和媒体目录。
2. 识别参与者、时间格式、消息类型、稳定消息 ID 和媒体引用。无法可靠判断 `user` 与 `persona` 时，先让用户确认角色映射。
3. 在 `data/import-staging/` 或系统临时目录生成标准 JSONL。需要编写来源解析代码时，放在 Git 忽略的 `scripts/local-importers/`，不得修改运行核心来适配来源字段。
4. 先执行校验预览：

   ```powershell
   npm run import:chat -- "E:\path\normalized.jsonl"
   ```

5. 检查输出的事件数、角色数、时间范围、消息类型、媒体缺失数和重复 ID。任何异常都先修正转换结果。
6. 如果 `data/history.rich.jsonl` 已存在，说明本次会替换当前人物的初始历史，并确认人物映射无误；随后应用：

   ```powershell
   npm run import:chat -- "E:\path\normalized.jsonl" apply
   ```

7. 运行 `npm run check` 和 `npm test`。启动服务后抽查文字、语音、表情与时间顺序，再关闭临时测试服务。

## 边界

- 不把来源名称、目录、字段或认证配置写入 `.env`、`server.js`、`lib/`、`public/` 或人物提示词。
- 不提交原始导出、标准化 JSONL、数据库、人物媒体、头像、语音、画像或临时解析器。
- 不下载远程媒体；只复制输入文件同目录或 `--media-root` 范围内的本地文件。
- 来源专属数据只能放进事件的 `sourceRef` 溯源对象，不能成为运行逻辑分支。
- 导入器会按内容哈希复制媒体并备份现有私有数据；不得删除用户的原始导出目录。
- 不从昵称、头像位置或消息方向静默猜测人物身份。
