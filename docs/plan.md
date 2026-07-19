# Plan 工作流

## 1. 定位

Plan 是可选工作流，不是所有执行的必经门。没有 Plan 时，Agent 可以按权限策略执行，但 Lens 必须记录用户请求、有效 Context 版本、审批结果、调用链、文件/外部影响和最终结果。

## 2. 创建与批准

Plan 可以由用户或 LLM 创建：

- 用户提交的 Plan 在提交动作中视为批准；
- LLM 创建的 Plan 必须由用户批准；
- 存在未执行 Plan 时，执行必须先获得批准；
- draft、pending approval 和 approved 状态都可查看，未执行内容可修改。

## 3. Revision

用户修改 Plan 产生新 revision。已批准 Plan 的任何修改都会使旧批准失效，必须重新批准。已完成 Plan 不覆盖，只能派生新版本。

Plan 修改只通知 LLM 并进入 Context，不自动重算或执行。

## 4. Patch 与执行

在应用前，用户可以编辑精确文件 diff。原始 patch 永久保留；应用、拒绝、修改和失败都产生事件。任何会造成外部副作用的 patch 或命令仍需经过权限与审批管线。
