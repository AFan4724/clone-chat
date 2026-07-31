# prompts 目录

这里集中放所有会直接喂给模型的提示词，避免把人格规则、Agent 工作流、重试规则散落在 JS 代码里。

## 目录约定

```text
prompts/
  agent/
    persona-agent.md       PersonaAgent 主系统提示词片段
    turn-input.md          每轮用户输入包装
    retry-output.md        output guard 失败后的唯一一次自检重试
    proactive-task.md      主动发消息场景提示
  tools/
    *.md                   OpenAI Agents SDK tool() 的工具说明
```

## 模板变量

模板使用 `{{变量名}}` 占位，由 `lib/prompt-loader.js` 做最简单的替换。例如:

```md
本轮意图:{{intent}}
最多输出 {{maxMessages}} 条聊天消息。
```

代码只负责传入上下文变量，不在代码里写大段 prompt。
