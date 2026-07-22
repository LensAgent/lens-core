---
name: pr-review
description: 三场景 PR 审查（自查 / 审他人 PR / catch-up 远程差异）。用 subagent 多维 fan-out 按 docs/code-review.md §3 的 5 个维度审 diff，安全关键代码触发"标记 + 升双人审"升级链。AI 只出报告或评论、永不 approve。自查与 catch-up 输出对话报告，审他人 PR 输出 gh pr review 评论。
---

<what-to-do>

## 何时用

用户要审查 PR、审查 diff、审查改动、review 别人的 PR、看远程改了什么、catch up、或 push 前自查。

## 前置

`gh` 已装且已 auth（`brew install gh && gh auth login`）。若未装：

- 场景 1（自查）和场景 3（catch-up）不受影响，照常跑。
- 场景 2（审他人 PR）降级：先将 `<N>` 校验为纯数字，再以参数数组构造 refspec 并分别执行 fetch 与 diff；不得把用户或 LLM 输入拼接进 shell 字符串。评论需手动贴到 GitHub。提醒用户装 `gh` 以恢复完整体验。

## 第一步：识别场景并取 diff

用户没明说场景时，按调用上下文推断；不确定就先问一句，别猜。

### 场景 1 · 自查（pre-push self-review）

- **触发**：「审一下我的改动」「push 前自查」「看看这次改的」。
- **取 diff**：`git diff <base>...HEAD`，`base` 默认 `dev`（`u/<name> → dev` 是 code-review.md §2 的第一级）。working tree 有未提交改动则一并 `git diff` 纳入。
- **输出**：对话报告。

### 场景 2 · 审他人 PR

- **触发**：「审一下 PR #N」「review 别人的 PR」。
- **取 diff**：先将 `<N>` 校验为纯数字，再通过参数数组传给 `gh pr diff`；需要本地跑或测试时才 checkout。默认只审 diff，不执行不可信 PR 代码。
- **输出**：只使用 `gh pr review <N> --comment --body-file <报告文件>`（**不加 `--approve`**）；禁止把用户或 LLM 生成的报告拼接进 Shell 字符串。

若必须本地运行或测试外部 PR，先使用无秘密、受限网络的临时隔离环境，检查 `package.json` 生命周期脚本和依赖安装行为，再显式执行；不得在宿主环境直接安装或运行不可信仓库代码。

### 场景 3 · catch-up（远程追进度）

- **触发**：「看看 dev/main 改了啥」「我跟远程差多少」「要不要 rebase」。
- **取 diff**：双向都要 —— `git fetch origin` 后，`git diff HEAD...origin/dev`（远程领先你的部分）+ `git diff origin/dev...HEAD`（你领先的部分）。
- **输出**：对话报告 + 冲突/rebase 建议。

## 第二步：审查内核（subagent 多维 fan-out）

拿到 diff 后，spawn 5 个 subagent（**一次最多并发 3 个**，按下方分批），每个负责 docs/code-review.md §3 的一个维度。每个 agent 输入同一份 diff + 该维度聚焦 prompt，返回结构化发现。

| agent | 维度（code-review.md §3） | 聚焦 |
|---|---|---|
| `bug` | bug、边界和错误处理 | 空指针 / 未处理 promise / 边界条件 / 错误被吞 |
| `test` | 测试缺口和失败路径 | 成功、失败、中断、拒绝、恢复路径是否覆盖 |
| `security` | 安全模式：密钥、SQL、输入校验、路径和命令注入 | **命中关键代码触发升级链（见第三步）** |
| `invariant` | 事件不可变性、revision 链和权限绕过 | 原始事实是否被覆盖、revision 是否产生新版本、权限边界 |
| `docs` | 文档与 CONTEXT、ADR、OPEN-DECISIONS 的矛盾 | 改动是否与术语 / 决策 / 未决项冲突 |

### 并发限制：一次最多 3 个 subagent

subagent 并发上限为 **3**（超过会撞账户速率限制 / 分类器不可用，整批雪崩）。5 个维度按风险优先级分两批：

| 批次 | 维度 | 理由 |
|---|---|---|
| 第一批（3） | `security` · `bug` · `invariant` | 代码逻辑层、风险最高（安全关键 + 缺陷 + 事件契约），必须早发现 |
| 第二批（2） | `test` · `docs` | 偏元层面（覆盖缺口 + 文档矛盾 / 仓库卫生），可后跑 |

第一批 3 个全部返回后再启动第二批。某维度 agent 失败时，重试或主 agent 补审仍占用该批次名额，不溢出并发。

每个 agent 的 prompt 必须要求：**基于事实验证**（用 `git log` / `ls` / `diff` 核对引用是否真实），不基于文档自述推断——即使是附注也要事实验证，不许「读了文档就下结论」。

每个 agent 返回：`文件:行 · 类别 · 问题 · 建议`。主 agent 汇总去重、按严重度排序。

### subagent 失败兜底

单个 subagent 调用失败（模型不可用、超时、安全分类器拦截等）**不阻断整体审查**：

1. **重试 1 次**该维度的 agent。
2. 仍失败 → **主 agent 自己补审该维度**，在报告里明确标注「⚠️ `<维度>` agent 失败，主 agent 补审（覆盖度可能不如独立 agent）」。
3. 不静默跳过该维度——缺失或降级补审的维度必须在报告顶部声明。

禁止：把 agent 失败当作「该维度无问题」。

## 第三步：安全升级链（必做）

`security` agent 命中以下任一类即触发升级：

- 密钥 / 凭证处理（生成、存储、传输、日志泄漏）
- 认证 / 授权逻辑（签名、nonce、token、会话）
- 加密（算法选择、密钥派生、IV/nonce 复用）
- 输入校验 / 路径穿越 / 命令注入 / SQL 注入
- 权限规则与绕过

命中时，报告顶部强制加：

```
⚠️ 安全关键代码 · 需第 2 位真人逐行审查（code-review.md §2）
涉及：<文件:行> · <类别>
作者须在 PR 说明里申请第 2 位 reviewer。
```

AI 只标记，不决定是否合并。

## 第四步：输出（场景驱动）

- **场景 1 / 3** → 对话报告：分维度列发现 + 顶部安全标记（若有）+ 收尾建议（提交 / 补测试 / rebase / 申请双人审）。
- **场景 2** → `gh pr review <N> --comment --body-file <报告文件>`：`--comment` = 中性评论（符合「永不 approve」），`--body-file` 避免 shell 引号坑；**不加 `--approve` / `--request-changes`**。注意：不加 `--approve` 时 gh 强制要求 `--comment`（否则报错退出）。

## 三条铁律

1. **AI 永不 approve。** 只出报告或评论。合并、request-changes、approve 都是人决定的（code-review.md §1：作者不能批准自己；AI 报告是输入不是结论）。
2. **作者不能批准自己。** 场景 1 自查的输出只是预审输入，不是签字；`u/<name> → dev` 仍需 1 位真人签字，安全关键代码还需第 2 位。
3. **判据不重新发明。** 维度、安全关键代码范围、SLA 全部引用 docs/code-review.md，本 skill 只规定"怎么用 AI 助手执行"。

## 不要做

- 不自动 approve / request-changes。
- 不替作者改代码（审查 ≠ 修复；可给建议，改动由作者做）。
- 不碰决策追踪文件（CONTEXT / ADR / OPEN-DECISIONS）——审查发现"文档矛盾"只报告，修订由人决定。
- 不引用 `waste/` 下的历史副本作为审查依据。

</what-to-do>
