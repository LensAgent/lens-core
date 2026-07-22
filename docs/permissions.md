# 权限、风险与审批

## VISION coverage

- Source: [VISION](./VISION.md) §4.2、§6.2–§6.5、§8.2。
- Covers: `V-CTRL-001`、`V-CTRL-002`、`V-CTRL-004`、`V-CTRL-005`、`V-CTRL-009`、`V-SEC-001`–`V-SEC-008`、`V-TRANS-007`、`V-DERIVE-001`–`V-DERIVE-005`。
- Assumptions/open: `V-OPEN-002`、`V-OPEN-003`、`V-OPEN-006` 保留本地威胁模型、外部认证和整库加密的安全边界。
- Deviations: 无已知产品语义偏离；`trusted-local` 和 SQLite 明文只表示当前安全边界，不能升级为安全保证。
- Validation: 每条 Capability Call 必须核对 Access、Risk、Policy、approval、actor、版本和审计路径；安全关键实现需人工逐行审查。

## 1. 两个维度

**Access** 表示 Agent/LLM 自动执行的默认递增能力范围：

| Access | 范围 |
|---|---|
| `Read` | 读取明确允许的 History、Window、Effective Context 和项目内容 |
| `Workspace` | 包含 Read，并允许项目工作区内的读写与受约束命令 |
| `External` | 包含 Workspace，并允许按规则访问项目外文件、网络、外部服务和普通外部进程；不含宿主级高敏能力 |
| `Full` | 包含 External，并允许按规则访问系统目录、凭据/密钥、权限提升、设备、系统服务管理及其他宿主级高敏能力 |

四级 Access 是 Agent/LLM 的默认基线，不取代操作级控制。Owner command 可以按 tool、path、command、network/service target 等对象配置 Agent 规则，既可收紧也可放宽基线；免认证 loopback 的 `owner/local-anonymous` 具有同等配置权。Agent/LLM 只能提议或收紧，不能自行放宽。最终 Agent Call 判定必须同时展示基线等级和命中的操作级规则。

Owner 直接发起 patch apply、Call replay 或其他 Capability command 时，可以绕过 Agent 的 Access、Risk、Policy 和 approval 计算，但仍执行 command schema、状态、expectedVersion、幂等、目标存在性和系统安全不变量校验。Delete、replay 等两阶段确认仍由各自 command contract 强制；Owner-direct 不等于可以伪造安全事实或跳过必要确认。

Reveal session 与 Task Persistent Reveal 都是 Owner-only 控制能力。Task Persistent Reveal 不能由 Agent、Skill、项目 AGENTS.md 或项目配置启用；在 `trusted-local` 模式下，`owner/local-anonymous` 仍具有完整开关控制权。

项目级 MCP manifest 不自动启动进程或连接 endpoint。首次激活必须由 Owner 通过 MCP activation contract 显式确认 Project、server ID、command/endpoint、配置 digest、所需环境变量名称和能力范围；秘密值不回显。Activation 只确认连接配置与 catalog，不等于对 server 发布的所有工具自动 allow；每个 MCP Capability Call 仍必须独立经过 schema、Access、Risk、Policy 和 approval 管线，返回内容默认是不可信 Result。配置或 schema digest 变化使旧启用失效并要求重新确认。该确认与 Delete/replay 一样属于 command 自身契约，不属于 Agent Policy。

`AGENTS.md` 与 Skill 中的自然语言约束只作为 Agent 指令和审计来源，不参与可强制授权计算。需要硬执行的约束必须存在于结构化 Policy；两者冲突时，Policy 决定 Call 能否执行，API 同时展示自然语言指令可能被违反的提示。

**Risk** 表示副作用：

| Level | 含义 |
|---|---|
| `L0` | 无副作用 |
| `L1` | 轻副作用，可逆或影响有限 |
| `L2` | 高副作用，可能影响项目或外部状态 |
| `L3` | 重副作用，破坏性、敏感或难以恢复 |

Lens 提供基础分类；用户可按 tool、path、command 和 target 自定义。

## 2. Approval mode

- `auto-approve`：规则允许后直接执行。
- `auto-review`：先由规则引擎判定，必要时调用用户选择的 review LLM。
- `ask`：暂停并要求用户确认。
- `deny`：拒绝执行。

默认策略：`L0 → auto-approve`、`L1 → auto-review`、`L2 → ask`、`L3 → deny`。无法可靠分类的调用按 `ask` 处理。

规则作用域从低到高为：

```text
global → project → Agent → task → single-call
```

后层可以覆盖前层，但只有 Owner command 可以放宽上层基线；这包括免认证 loopback 的 `owner/local-anonymous`。Agent/LLM 产生的规则只能收紧。API 必须展示最终规则、覆盖来源、actor 和原因。安全策略由 Owner 配置，但不得覆盖 VISION 定义的安全不变量：未知或无法可靠分类的风险必须进入 `ask`，不能被规则静默放行。除这些不变量外，具体策略不预设不可调整的产品阈值。

五级规则使用统一 Policy aggregate 与 `policy-get/list/create/revise/delete` contract。每项携带 scopeType/scopeId、rule target、aggregate version 和 actor；修改使用 expectedVersion。不同 scope 不使用彼此分叉的 command schema。

`rule target` 是带 discriminator 的结构化 selector，不是任意字符串。长期模型区分 `operationId`、Capability/tool、路径、命令和 network/service target；首条纵切只实现前三类：`operationId`、Capability/tool、规范化 workspace-relative path，并以精确匹配为主。路径规范化必须拒绝 NUL、绝对路径、Windows drive/UNC 路径和归一化后越出 workspace 的 `..`；符号链接解析、目标身份绑定和 TOCTOU 防护必须由实际 adapter 提供，否则只能进入保守的 `ask` 或拒绝。`command` 与 `network/service` 等待真实 Shell、进程和网络 adapter 出现后再实现。自然语言、任意正则、Shell 文本相似度和未定义字段不能参与授权；schema 不支持或校验失败时必须显式拒绝或进入保守的 `ask`，不得静默忽略。规范化 target、命中字段、Policy scope/version 和原因必须出现在 decision projection 与事件中。详细 selector 字段、有限 matcher 和同层冲突优先级见 [OPEN-DECISIONS](./OPEN-DECISIONS.md#od-policy-target-match)。

Policy 修改提交后，所有受该 Policy 影响的 active `call-approval` Wait 必须在同一变更流程中按新版本重新计算，并原子递增 Wait/decision version、使旧 resolution 失效；旧 resolution 到达时必须返回 conflict，不得继续执行旧判定。Plan approval、user input、compression recovery、budget 等非 Call Wait 不参与。旧 policyVersion、旧判定和重算因果关系保留在事件中。重算结果完全生效：`deny` 立即拒绝，`ask` 保持等待，`auto-review` 重新 review，`auto-approve` 立即执行对应 Call。之后新建的 Call Wait 直接使用新 Policy。

因此 Policy 修改本身可能触发外部副作用。提交前必须展示受影响 Wait、Call payload、旧新判定和预期动作，并要求用户确认这组影响；单个 Call 的执行失败不得回滚已经提交的 Policy revision，失败结果分别进入事件流。

## 3. Review LLM

review LLM 使用独立的、用户可配置的 review provider/model，不由被审查 Agent 任意替换。规则引擎先运行，只有需要时才调用 review LLM。

review 结果只能是 `allowed`、`ask` 或 `denied`，且只有 Policy 已选择 `auto-review`、规则引擎允许该 Call 进入审查时才有效。`allowed` 只表示通过本次审查，不能绕过 Access、Risk、Policy 或 Owner 的硬约束，也不能修改 Policy；`ask` 创建 `call-approval` Wait，`denied` 拒绝执行。敏感字段默认脱敏；用户可以配置是否向 review LLM 发送原文，并保留授权记录。

review LLM 使用与执行 Agent 分离的有序 provider/model fallback 列表。超时、限流、provider error 或未通过 review schema 校验时尝试下一配置；全部失败后结果降级为 `ask` 并创建 `call-approval` Wait。不得自动 allow、自动 deny或采用被审查 Agent 的建议替代独立 review。

## 4. Pending 管线

所有由 LLM 生成的 MCP/tool/function Call 先依据版本化 operation ID 和 Capability contract 进行特化 Capability 选择，再进入 pending：

1. 先保存原始调用，并记录语义匹配、特化关系、声明来源、配置/schema digest、候选和选择原因；MCP activation 不替代逐 Call 的 admission、授权或特化优先级确认；
2. 若存在满足能力、配置和权限要求且 contract 完整的特化 Capability，按 registry 的版本化优先级选择唯一最高项；副作用不可互换的候选必须作为不同语义操作处理；
3. 展示精确 payload 和结构化视图，默认折叠；
4. 默认脱敏敏感值；
5. 计算 Access、Risk、规则命中和审批结果；
6. 执行、等待或拒绝；
7. 保存 Result、由 Result 声明的影响和后续 LLM 可见版本。

特化 Capability 被拒绝、不可用或执行失败时，Agent 不得自动退回通用 Capability。Owner 若确认改用通用实现，必须提交新的、带原 Call 因果引用的 Owner-direct override command；该命令不修改原 Call，独立执行 schema、目标和 registry revision 校验，并重新计算 Risk/Policy。Owner 确认是最终授权，不等待 Agent approval，但完整评估和审计结果必须保留。

如果候选没有唯一最高优先级，或其语义/副作用无法证明可互换，Lens 必须停止自动选择并创建 Owner `ask`（或要求模型明确表达不同语义操作）；不得按注册顺序、返回顺序或模型偏好选择。

Registry 或 Capability 配置在 Call 创建后发生变化，不会重新绑定该 Call。已选 Capability 在执行前失效时，当前 Call 以确定性不可用失败收束；不得自动选择通用替代，Owner 必须通过新的 Owner-direct override command 重新评估。

Capability 选择器不得把工具名称、自然语言相似度或任意 Shell 文本当作 operation ID，也不得自动重写 Shell。对 `shell.execute` 中具体命令的限制由结构化 Policy 按明确命令模式表达，并独立进入 Risk/Policy 判定。

特化 Capability 的 contract 必须能约束输入、Result、effect/Risk、幂等、取消和影响对象；缺少必要 contract 时，不能仅凭名称或描述获得优先级，必须按未知能力处理并进入保守的 `ask` 或拒绝路径。

通用 Capability 不因特化 Capability 存在而全局隐藏；只有与已选特化 operation ID 重叠的操作被模型工具面和 Policy 限制。特化工具不可用时也不自动解除该限制，必须由 Owner 发起 override。

被特化关系拒绝的 Call 以结构化、可修复的 `call.result(ok=false)` 返回，例如稳定 code=`capability_specialization_required`、匹配的 operation ID、推荐 Capability/schema 和 registry revision。该 Result 可以让模型在预算内重新生成新的 Call，但不得修改原 Call；错误不得泄露凭据、秘密路径或隐藏 Policy 细节。
上述特化优先是 Agent/LLM 的自动选择约束，不限制 Owner-direct command。Owner-direct 使用通用 Capability 时仍必须展示特化候选，独立校验 schema、目标和 registry revision，重新计算 Risk/Policy，并保留 override 审计；Owner 确认是最终授权。
LLM 调用本身和 Skill activation 不属于外部可执行 Call。Lens 内部 `skill-list`、`skill-load` 固定为无需人工审批的只读操作并完整记录事件；Skill 引发的 MCP/tool/function Call 仍必须遵守 pending 管线。

Owner 修改当前 pending Call 后提交，保存 revision 并以 Owner 直接意图绕过 Access/Risk/Policy，解决原 Wait 后继续首次执行。历史 Call revision 不执行；Owner replay 同样绕过 Agent Policy，但仍需 replay contract 的独立确认。

## 5. Capability execution boundary

Permission decision 与实际执行隔离是两个边界：Policy 决定“能否执行”，Execution adapter 决定“在哪个受控环境执行”。无副作用、可证明为 `L0` 的纯计算或只读 Capability 可以先在 Lens runtime 内执行；文件写入、Shell、外部进程、网络和 MCP 等副作用 Capability 必须经过受控 adapter，不得因为通过了 approval 就直接获得宿主进程的全部权限。

首条验收纵切的 adapter contract 至少记录并约束 cwd、环境变量、输入/输出大小、超时、AbortSignal 取消、子进程归属和外部目标；取消无法确认停止时，Call 必须保留 `outcome=unknown`，不得伪造已回滚。adapter 的启动、执行、返回、取消、超时和 unknown outcome 都进入事件流。

首条纵切不宣称提供完整 OS sandbox、跨平台强制隔离或网络级防护。OS sandbox、系统调用限制和更强的进程隔离保留在独立安全设计边界中；在该设计完成前，来自 Agent/LLM 的 `bash` 不获得隐含信任，必须经过显式 Policy、approval 和受控 adapter；`trusted-local` 仍不能防御恶意本地进程。
