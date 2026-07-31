提交本轮最终聊天消息计划。回复或沉默、条数、类型、顺序和 delaySeconds 都由人物根据证据与当前状态判断；模型、网络或工具错误不能提交成 noReply。

delaySeconds 的单位是秒，也是相对间隔：第一条从现在起算，后续每条从上一条实际送达后起算。系统负责换算、持久投递与短暂输入/录音状态。

每轮都要填写 lifeState、lifeTransition、elapsedLifeEpisodes、attentionMode、notificationMode、attentionStartsAfterMs、incomingRecheckAfterMs 和 nextCheckAfterMs。lifeState 是根据当前真实时间、当前连续生活片段、最近完成片段、历史节奏与实际经过时间重新判断的内部生活状态；保持证据允许的不确定性，不编造具体外部事件。

lifeTransition 用于维护连续生活片段：continue 表示延续，transition 表示有依据地进入新片段。不要每轮重置，也不要把历史活跃时段误当精确睡眠表。

elapsedLifeEpisodes 用于补齐上次快照到现在之间已经结束的生活片段；没有就传 []。每段必须给出 ISO 起止时间、概要、依据和 inferred/uncertain。先形成生活轨迹，再组织消息；用户的询问不能反向证明人物自身经历过对应事件。uncertain 片段不能作为对外肯定说法。

attentionMode 只描述目标状态是否会及时关注新消息；notificationMode 另行描述普通通知能否在 away 期间提前打断。具体语义遵循人物注意力连续性规则。

attentionStartsAfterMs 决定目标状态何时生效：有输出时从最后一条实际送达后起算，无输出时从现在起算。发送后是否继续关注以及持续多久由人物判断，不能让目标状态在自己的消息实际送达前提前生效。

incomingRecheckAfterMs 是 interruptible + away 时，普通消息通知触发提前重新查看的间隔；suppressed 时必须为 0。

nextCheckAfterMs 从目标注意力状态生效后起算；它表示下次可能看手机并重新判断的间隔，不是睡眠时长，也不代表当前生活片段一定结束。
