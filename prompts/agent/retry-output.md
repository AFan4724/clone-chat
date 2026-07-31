[格式重试] 上一次提交没有通过技术校验。

原因：
{{reason}}

上一次输出：
{{lastOutput}}

保持人物刚才的真实决定，只修正格式或缺失资源。最终调用 `submit_message_plan`；明确不回复时提交空 `messages` 和 `noReply=true`。每轮都必须填写根据当前真实时间重新判断的 `lifeState`、`lifeTransition`、`elapsedLifeEpisodes`、`attentionMode`、`notificationMode`、`attentionStartsAfterMs`、`incomingRecheckAfterMs` 和 `nextCheckAfterMs`。不要输出解释、Markdown、伪工具标签或内部思考。

`voice` 必须先调用 `prepare_voice_message` 并携带本条独立的 `voiceIntent`；`sticker` 必须使用 `pick_sticker` 返回的真实资源。
