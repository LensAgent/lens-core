# 导入、复核与设计依据

## 1. 研究包已补齐

用户提供 `D:\Edge Download\lens-research-2026-09-08.zip`。本地原样复制并在检查所有条目不会越出目标目录后解压到研究资料目录。原件仍在 `expansion/data/research-roadmap-6a9f4985/`；原始 ZIP 71,812 bytes，SHA-256：

`c706c19d8fa1d12f122fdaec2c727ee9d0198f271439d49e5ab55df3a00ac38f`

33 个文件；`checksums.sha256` 的 32 个条目全部匹配，清单自身不列入。五份源码与包声明的 `98e8763`、当前 HEAD `12eb62c` 中的相同路径 Git bytes 一致。之前从浏览器代码预览保存的三个 JSON 与 ZIP 内对应 JSON 语义一致。此前“ZIP 尚未取得”的状态已在本地 intake 记录更新。

已阅读原版研究报告、合同路线、claims、实验 loader、模块探针、取消原型与性能脚本，以及配对分析实现。原报告的某些引用标签与实际上下文不一致，例如 `[S1]` 固定指向 context.ts，却被部分模型/输出陈述复用；本轮依据实际代码路径与实验 ID 建立下表，不复制这种别名错配。

## 2. 本机复跑实际覆盖

先检查脚本，再将完整包复制到 `future-design/data/pack-node24/` 运行，保留原始 Linux/Node22 数值。使用项目现有 TypeScript，不安装上游依赖，不改生产源码。JSON 输出也保留原脚本字节语义，不偷偷修改原证据标签。

| 检查 | 本机结果 | 证据范围 |
|---|---|---|
| ZIP/源码完整性 | 32 个 hash、5 个源码快照一致 | 来源与快照完整性，非所有源码功能审计 |
| `probes/run.cjs` | exit 0；21 条观察、13 条合同不成立；与原证据相同 | 脚本 exit 0 是采集完成，不是缺陷修复通过 |
| 工具协议矩阵 | 36 个组合与原结果一致 | 人工压力输入，非真实任务失败率 |
| `probes/cancellation-ablation.cjs` | exit 0；四格执行次数 1/1/1/0 | 真实两模块 + Store/Adapter 替身，原型未全系统验收 |
| `probes/measure-context.cjs` | exit 0；重复扫描增长再次出现 | 强制 Collapse，无 SQL/Provider/真实负载 |
| `evals/analyze_pairs.py --self-test` | exit 0；4 个合成分析检查 | 无真实模型结果；没有重跑 36 场景全部 grader |

环境为 **Windows x64、Node v24.16.0、TypeScript 5.9.3**。原 `run.cjs` 的 warning 字面量硬编码“Node 22”，复制运行仍会输出该旧描述；真实 `environment.node/platform/typescript` 字段与本轮 receipt 才是此次执行环境。不能据此称已完成支持环境全链路，因为依赖替身仍在。

[导入与复核机器记录](evidence/import-and-revalidation.json)；[21 项探针/36 组合](evidence/node24-module-probes.json)；[取消四格](evidence/node24-cancellation-ablation.json)；[性能原始样本](evidence/node24-context-complexity.json)。真实模型调用为 0。

## 3. 新证据如何约束未来设计

| 结论 / 等级 | 代码与本机实验 | 必须体现在设计中的约束 |
|---|---|---|
| Observed：协议合法时工具内容仍能进入 system 摘要 | [context.ts:112](../../../src/runtime/context.ts:112) microcompact/localSummary → [model.ts:54](../../../src/runtime/model.ts:54) instructions；`TRUST-valid-protocol` | 原子协议与来源权限分别检查；不等于已成功 prompt injection |
| Observed：预算会切坏 JSON/UTF-8 并丢 handle | [context.ts:146](../../../src/runtime/context.ts:146) toolResultBudget；`ENCODING-tool-budget`，normalizer 有正确对照 | envelope 必保留元数据与可缩减正文分离；R1×R2 联合验收 |
| Observed：预取消在两层传播丢失 | [calls.ts:22](../../../src/runtime/calls.ts:22) dispatch → [scheduler.ts:32](../../../src/runtime/scheduler.ts:32) acquire；四格实验 | 两层已有状态/事件/清理责任；不能只应用一个 if |
| Observed：两层完成后保留 listener | calls dispatch finally、scheduler release；`LISTENER-call-runtime`/`LISTENER-scheduler` | relay 创建者明确 dispose；数量不是 MB/hour 泄漏率 |
| Observed + Inferred：父等待占槽阻碍子执行 | [kernel-capabilities.ts:76](../../../src/runtime/kernel-capabilities.ts:76) → Store.waitForSubagent；`WAIT-slot-inversion` | 纯等待不占尽执行容量；需要真父子 E2E，不声称永久死锁 |
| Observed：Collapse 重复扫描 | [context.ts:120](../../../src/runtime/context.ts:120) while estimate；独立扫描计数 | 一次选择保留单元+最终核验，避免逐消息全量重估；未实现优化 |
| Observed：计划和原生状态消费者不足 | [Store.updatePlan](../../../src/store/store.ts:1194)、[ContextSource](../../../src/runtime/context.ts:25)、[ModelMessage](../../../src/contracts/model.ts:3) | 先接入工作集与原生 input 合同，避免新增没有消费者的表 |

本机 100/200/400 项（每项 512 bytes）中位计时约 **41.53/155.45/640.28 ms**，分别扫描 **2,739,150/10,888,300/43,416,600 bytes**；计时各 5 次，另跑插桩。支持平方增长机制，不是版本提速结果、生产 p95 或跨竞品性能比较。

## 4. 证据分层与剩余工作

本次只将前述机制从外部 Node22 研究包复核到本机 Node24；没有把其余 Store/Provider/Executor 替身替换成真实系统。不要将 13 个合同不成立条目和旧报告 13 个命名复现视为同一组。

未来设计里的工作集、verifier、新输入合同、策略选择和候选分支均未产品化。真实模型任务成功率尚未测量，竞品比较仍为前轮固定源码和官方材料。付费实验还需真实 driver、模型 snapshot、端点、价格和预算配置；本轮设计不依赖这些输入即可完成，不请求用户在聊天中提供密钥。

下一步应在现有真实运行栈做少量命名合同验证，再运行配对 pilot。新设计应先保留 B0 和独立处理臂；确定性非法协议/预取消问题无须等待大量付费评测才修。跨层修复与任务增益分别记录，避免“检查通过”替代“任务有效”。

## 5. 复现与文件检查

本轮新增 [revalidate_pack.py](revalidate_pack.py)。从仓库根目录执行：

```powershell
python docs/2026-09-07-01/future-design/revalidate_pack.py
```

依赖本地已解压的原研究包与项目已有依赖。脚本拒绝覆盖已有 `data/pack-node24`，后续复验须使用新的工作目录保存独立运行；不删除旧数据换取可重复运行。脚本记录 source hash、实际环境、退出码，并导出本轮 evidence。原包完整性检查不会改写原件。

执行 [validate_documents.py](validate_documents.py) 已通过：8 份 Markdown、92 个本地文件目标、代码围栏、Python 语法、证据计数和变更范围；结果见 [document-validation.json](evidence/document-validation.json)。远端 URL 可用性及 heading anchor 不在此检查范围。

没有改 TypeScript 生产代码，因此不重复全项目 build/typecheck；没有升级 lockfile 或修改历史架构图。全部可提交变更位于指定研究目录，原 ZIP、完整私有对话与复跑工作副本继续被 `data/` 规则忽略。
