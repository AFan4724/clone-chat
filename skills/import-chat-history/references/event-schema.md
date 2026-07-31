# 标准聊天事件协议

输入为 UTF-8 JSONL，每行一个对象。对象按 `occurredAt` 排序与否均可，导入器会重新排序。

## 字段

| 字段 | 必需 | 说明 |
|---|---:|---|
| `id` | 建议 | 来源稳定消息 ID；缺失时导入器生成内容指纹 |
| `occurredAt` | 是 | 含时区的 ISO 8601 时间，如 `2025-03-01T20:15:30+08:00` |
| `role` | 是 | `user`、`persona` 或 `system` |
| `type` | 是 | `text`、`sticker`、`image`、`voice`、`video` 或 `system` |
| `text` | 否 | 文字正文或媒体占位说明 |
| `transcript` | 否 | 语音转写；不得把推测内容写成转写 |
| `mediaPath` | 否 | 本地媒体路径，默认相对 JSONL 所在目录解析 |
| `avatarPath` | 否 | 本地头像路径，解析规则同 `mediaPath` |
| `durationSeconds` | 否 | 语音或视频时长，非负数 |
| `stickerLabel` | 否 | 已知的表情语义；不确定时留空 |
| `sourceRef` | 否 | 来源格式、原始 ID 或索引等可选溯源对象 |

未知字段会被忽略。远程 URL 不属于 `mediaPath`；媒体缺失时保留事件并记录缺失状态。

## 示例

```json
{"id":"m-1001","occurredAt":"2025-03-01T20:15:30+08:00","role":"user","type":"text","text":"到家了吗","sourceRef":{"messageId":"1001"}}
{"id":"m-1002","occurredAt":"2025-03-01T20:16:04+08:00","role":"persona","type":"voice","transcript":"刚到","mediaPath":"media/voice-1002.wav","durationSeconds":1.8,"sourceRef":{"messageId":"1002"}}
```

## 转换要求

- 保留原话、原始时间与原始顺序，不润色、不补写、不翻译。
- 撤回、转账、红包、通话等事实使用 `role: "system"` 与 `type: "system"`，不要伪装成人物说话。
- 表情、图片和语音不能仅靠文件名推断正文；不确定的语义留空。
- 同一导出内 `id` 必须唯一；没有稳定 ID 时省略，让导入器生成确定性指纹。
