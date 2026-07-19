# Provider 与 Runtime

## 1. Provider 边界

Provider 只实现：

- LLM request / response；
- 流式文本、reasoning 和 tool-call 片段（provider 提供时）；
- 模型能力、上下文限制和错误归一化。

Provider 不实现 Agent loop、Context 合成、压缩版本、Plan、权限、工具执行、subagent 或事件历史。

Lens 支持多个 provider；不同 Agent 可以使用不同 provider/model。fallback 规则用户可配置，默认同一 LLM 请求失败 5 次后切换到下一个配置。

## 2. 可见性

Lens 将 provider 流规范化为事件。provider 支持时展示文本、reasoning、tool-call 片段和状态变化；不支持时退化为完成事件。Lens 不声称能够展示 provider 未返回的隐藏 reasoning。

## 3. Compression 与 review

compression LLM 用户可配置，默认沿用当前 Agent provider/model。review LLM 使用独立 review 配置，默认只接收脱敏数据。

## 4. Runtime 与工具链

- 首等 runtime：Node、Bun；目标平台：Windows、Linux、macOS。
- 默认包管理器：pnpm。
- 构建方向：tsup，输出 ESM、CJS 与 `.d.ts`。
- 测试框架尚未确定；测试接口通过 adapter 隔离具体 runner。

实现阶段必须在 Node 与 Bun 上验证核心事件、状态机、存储和 control API 的兼容性。
