# 架构总览

## 1. 边界

`lens-core` 是独立的 headless Agent harness。provider 只提供 LLM 能力；Lens 自己实现所有控制、执行和追溯。前端另立，通过 control API 和事件流消费核心状态。

```text
Frontend(s)
    │ HTTP Command/Query · SSE · future WebSocket
    ▼
Control API
    ▼
Lens Runtime
    ├─ Agent loop / Run state machine
    ├─ Context / compression / revision
    ├─ Plan / approval / retry
    ├─ Permission / risk / review
    ├─ MCP / tool / skill pending pipeline
    ├─ subagent orchestration
    ├─ Provider adapter
    └─ Event store / projections
          ├─ SQLite event log
          └─ query projections
```

## 2. 分层职责

| 层 | 职责 | 不负责 |
|---|---|---|
| Provider adapter | LLM 请求、流式响应、能力声明、错误归一化 | Agent loop、工具执行、权限、历史 |
| Agent runtime | Run、Context、Plan、状态迁移、LLM 循环 | UI 渲染、基础模型实现 |
| Control plane | Command、Query、事件订阅、认证和错误 | 自行改变领域事实 |
| Capability pipeline | MCP/tool/skill 调用 pending、风险、审批、执行、返回 | 绕过用户规则 |
| Event store | 追加不可变事件、版本、cursor、投影重建 | 覆盖原始事件 |
| Projection | 面向 API 的当前视图、Thread/Agent 查询 | 作为唯一事实来源 |

## 3. 事实与投影

每个领域变化先产生 typed event，再由投影更新查询视图。用户修改、重试、审批和删除都通过新事件表达。投影损坏时可以从 SQLite 事件库重建。

本地存储默认 SQLite 明文，用户可配置系统密钥支持的加密；原始事件默认永久保留。

## 4. 运行时边界

- Node 与 Bun 为首等 runtime；其他 JavaScript runtime 以标准兼容为目标。
- 默认包管理器为 pnpm。
- 构建方向为 tsup，输出 ESM、CJS 和 `.d.ts`。
- 测试框架尚未确定，核心接口不得依赖具体测试 runner。

## 5. 控制边界

所有外部控制都必须经过领域命令和权限检查。LLM 本身不需要用户审批；LLM 产生的 MCP/tool/function/skill 调用必须经过 pending、风险和审批管线。

control API 默认只监听 loopback。外部绑定必须显式开启，并使用预定义 token 或 RSA 签名认证；明文 HTTP 可以配置，但 UI 与 backend logs 必须输出 warning。Nginx 等反向代理场景支持 Proxy Protocol。
