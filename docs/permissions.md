# 权限、风险与审批

## 1. 两个维度

**Access** 表示能力范围：

| Access | 范围 |
|---|---|
| `Read` | 读取明确允许的上下文和项目内容 |
| `Workspace` | 项目工作区内的读写与命令 |
| `External` | 项目外文件、网络、外部服务和外部进程 |
| `Full` | 其他明确授权的完整能力 |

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

后层可以覆盖前层，但 API 必须展示最终规则、覆盖来源和原因。所有安全策略最终由用户配置；系统不设置不可绕过的产品硬门。

## 3. Review LLM

review LLM 使用独立的、用户可配置的 review provider/model，不由被审查 Agent 任意替换。规则引擎先运行，只有需要时才调用 review LLM。

review 结果只能是 `allowed`、`ask` 或 `denied`，不能绕过用户规则。敏感字段默认脱敏；用户可以配置是否向 review LLM 发送原文，并保留授权记录。

## 4. Pending 管线

所有由 LLM 生成的 MCP/tool/function/skill 调用先进入 pending：

1. 保存原始调用；
2. 展示精确 payload 和结构化视图，默认折叠；
3. 默认脱敏敏感值；
4. 计算 Access、Risk、规则命中和审批结果；
5. 执行、等待或拒绝；
6. 保存返回、影响和后续 LLM 可见版本。

LLM 调用本身不需要审批，但其生成的调用必须遵守这条管线。
