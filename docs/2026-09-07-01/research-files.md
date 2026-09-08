# 研究文件列表

更新日期：2026-09-08。配合 [阅读指引和摘要](reading-guide.md) 使用；[README.md](README.md) 为总入口。

## 清单范围

下列逐文件表覆盖本研究目录已提交文件及本次新增的两篇导航文档，不包含仓库其他历史日期的研究。`data/` 下的完整上游仓库、私有对话和运行副本不属于提交清单，另在文末说明。文件数量是本次编目快照，后续新增文件需更新此表。

提交范围合计 **114 个文件**。表中“结果”描述其内容，不表示所有被测不变量成立，也不表示真实模型任务评测已经完成。

## 根目录：总报告、专题与架构产物（26 个）

| 文件 | 用途 |
|---|---|
| [.gitattributes](.gitattributes) | 研究产物换行规则。 |
| [.gitignore](.gitignore) | 忽略各级 data/ 原始资料和运行副本。 |
| [Lens Harness 深度研究任务.md](Lens%20Harness%20%E6%B7%B1%E5%BA%A6%E7%A0%94%E7%A9%B6%E4%BB%BB%E5%8A%A1.md) | 独立研究任务书全文副本，规定方法、范围和输出。 |
| [README.md](README.md) | 研究总入口与第一轮执行摘要。 |
| [architecture.html](architecture.html) | 可交互实际架构图。 |
| [architecture.json](architecture.json) | 架构图的结构化生成输入。 |
| [architecture.md](architecture.md) | 实际架构分析；以源码和运行路径为依据。 |
| [architecture.visual-check.1440x900.dark.png](architecture.visual-check.1440x900.dark.png) | 对应尺寸与主题的架构图视觉检查截图。 |
| [architecture.visual-check.1440x900.light.png](architecture.visual-check.1440x900.light.png) | 对应尺寸与主题的架构图视觉检查截图。 |
| [architecture.visual-check.2048x1320.dark.png](architecture.visual-check.2048x1320.dark.png) | 对应尺寸与主题的架构图视觉检查截图。 |
| [architecture.visual-check.2048x1320.light.png](architecture.visual-check.2048x1320.light.png) | 对应尺寸与主题的架构图视觉检查截图。 |
| [architecture.visual-check.html](architecture.visual-check.html) | 架构图视觉检查展示页。 |
| [architecture.visual-check.json](architecture.visual-check.json) | 架构图视觉检查结构化记录。 |
| [competitor-comparison.md](competitor-comparison.md) | 第一轮六系统比较；后续源码深读见 expansion/competitor-dossiers.md。 |
| [harness-capability-matrix.md](harness-capability-matrix.md) | 第一轮能力实现状态与完整度矩阵。 |
| [implemented-but-ineffective.md](implemented-but-ineffective.md) | 功能有声明/存储/接口但未形成有效执行链的情况。 |
| [missing-capabilities.md](missing-capabilities.md) | 第一轮缺失能力分析；细化版本见 expansion/capability-atlas.md。 |
| [model-capability-analysis.md](model-capability-analysis.md) | 当前 Harness 对模型能力的限制与潜在增强。 |
| [module-review.md](module-review.md) | 核心模块设计问题、影响和代码依据。 |
| [performance.md](performance.md) | 性能结果、热点、开销和测量范围。 |
| [reading-guide.md](reading-guide.md) | 四组材料关系、推荐阅读路线、结论摘要与证据边界。 |
| [recommendations.md](recommendations.md) | R1–R10、P0–P3 与紧急修复优先级。 |
| [research-files.md](research-files.md) | 本文件；提交范围逐文件目录及本地原始资料说明。 |
| [resource-usage.md](resource-usage.md) | 内存、CPU、监听器、连接与其他资源分析。 |
| [runtime-flow.md](runtime-flow.md) | 入口、模型、工具、状态与下一轮输入的真实调用链。 |
| [tsconfig.json](tsconfig.json) | 相应研究目录脚本的 TypeScript/检查配置。 |

## experiments/：隔离复现与 wire 验证（8 个）

| 文件 | 用途 |
|---|---|
| [experiments/README.md](experiments/README.md) | 实验清单、执行方法和局限。 |
| [experiments/boundaries.mjs](experiments/boundaries.mjs) | 边界与生命周期机制实验。 |
| [experiments/boundary-results.json](experiments/boundary-results.json) | 边界实验结果。 |
| [experiments/fixture.mjs](experiments/fixture.mjs) | 隔离实验共用夹具。 |
| [experiments/reproduce.mjs](experiments/reproduce.mjs) | 第一轮核心机制复现脚本。 |
| [experiments/results.json](experiments/results.json) | 相应目录实验或 benchmark 的原始结果。 |
| [experiments/wire-and-startup.mjs](experiments/wire-and-startup.mjs) | 真实 AI SDK 配合模拟 Provider 的 wire/启动实验。 |
| [experiments/wire-startup-results.json](experiments/wire-startup-results.json) | wire 与启动实验结果；不代表真实模型任务成绩。 |

## benchmarks/：性能与 CPU profiling（5 个）

| 文件 | 用途 |
|---|---|
| [benchmarks/README.md](benchmarks/README.md) | benchmark/profiling 方法、结果入口和局限。 |
| [benchmarks/measure.mjs](benchmarks/measure.mjs) | Context、工具、历史等性能测量脚本。 |
| [benchmarks/profile-results.json](benchmarks/profile-results.json) | profiling 分析结果。 |
| [benchmarks/profile.mjs](benchmarks/profile.mjs) | CPU profiling 采集脚本。 |
| [benchmarks/results.json](benchmarks/results.json) | 相应目录实验或 benchmark 的原始结果。 |

## research-notes/：第一轮过程与校验（9 个）

| 文件 | 用途 |
|---|---|
| [research-notes/call-chain-notes.md](research-notes/call-chain-notes.md) | 关键调用链过程笔记。 |
| [research-notes/fetch-sources.mjs](research-notes/fetch-sources.mjs) | 第一轮公开外部资料采集脚本。 |
| [research-notes/inventory.mjs](research-notes/inventory.mjs) | 生成源码清单与 hash 等元数据。 |
| [research-notes/progress.md](research-notes/progress.md) | 第一轮研究过程记录。 |
| [research-notes/repository-map.md](research-notes/repository-map.md) | 源码与模块地图。 |
| [research-notes/source-inventory.json](research-notes/source-inventory.json) | 48 个源码文件的基线、hash、行数与导入信息。 |
| [research-notes/validate.mjs](research-notes/validate.mjs) | 第一轮产物验证脚本；会更新原轮验证记录，运行前读说明。 |
| [research-notes/validation-results.json](research-notes/validation-results.json) | 对应研究阶段的验证结果快照。 |
| [research-notes/verification.md](research-notes/verification.md) | 对应阶段实际检查、复现方法与未验证范围。 |

## research-notes/sources/：第一轮外部资料（16 个）

| 文件 | 用途 |
|---|---|
| [research-notes/sources/aider-repomap.txt](research-notes/sources/aider-repomap.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/aider-testing.txt](research-notes/sources/aider-testing.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/claude-loop.txt](research-notes/sources/claude-loop.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/claude-sandbox.txt](research-notes/sources/claude-sandbox.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/claude-subagents.txt](research-notes/sources/claude-subagents.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/codex-app-server.md](research-notes/sources/codex-app-server.md) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/codex-approvals.md](research-notes/sources/codex-approvals.md) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/codex-subagents-official.md](research-notes/sources/codex-subagents-official.md) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/codex-subagents.txt](research-notes/sources/codex-subagents.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/index.json](research-notes/sources/index.json) | 来源 URL、抓取状态、时间及相关元数据索引。 |
| [research-notes/sources/langgraph-durable.txt](research-notes/sources/langgraph-durable.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/langgraph-persistence.txt](research-notes/sources/langgraph-persistence.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/opencode-agents.txt](research-notes/sources/opencode-agents.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/opencode-permissions.txt](research-notes/sources/opencode-permissions.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/pydantic-agents.txt](research-notes/sources/pydantic-agents.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [research-notes/sources/pydantic-output.txt](research-notes/sources/pydantic-output.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |

## expansion/：竞品与能力扩展（18 个）

| 文件 | 用途 |
|---|---|
| [expansion/README.md](expansion/README.md) | 竞品与模型能力扩展总报告。 |
| [expansion/amplification-design.md](expansion/amplification-design.md) | 工作集、检索、验证、搜索与 Memory 等模型能力增强方案。 |
| [expansion/capability-atlas.md](expansion/capability-atlas.md) | 26 项能力缺口、参照、作用、代价、归属与验收。 |
| [expansion/capture_code.py](expansion/capture_code.py) | 从上游 checkout 生成固定源码证据。 |
| [expansion/code-evidence.json](expansion/code-evidence.json) | 固定 revision、路径、行号、hash 与编号源码片段。 |
| [expansion/code-evidence.md](expansion/code-evidence.md) | 42 段竞品固定 commit 源码证据导航。 |
| [expansion/collect_references.py](expansion/collect_references.py) | 采集公开论文摘要和官方资料。 |
| [expansion/competitor-dossiers.md](expansion/competitor-dossiers.md) | 八个代表项目的调用链、默认行为、收益条件和限制。 |
| [expansion/evaluation-plan.md](expansion/evaluation-plan.md) | Raw/B0/B1/E1–E9、12 类任务及配对/预算评估方法。 |
| [expansion/extract_share.py](expansion/extract_share.py) | 提取公开分享页对话；输入与完整输出在本地 data/。 |
| [expansion/mechanism-probes.mjs](expansion/mechanism-probes.mjs) | 7 条机制实验；无真实模型调用。 |
| [expansion/mechanism-results.json](expansion/mechanism-results.json) | 扩展机制实验数据及测量边界。 |
| [expansion/methodology.md](expansion/methodology.md) | 分享对话研究方法的吸收、版本纠正与证据等级。 |
| [expansion/research-evidence.md](expansion/research-evidence.md) | 11 篇论文摘要与官方资料的结论及可迁移边界。 |
| [expansion/tsconfig.json](expansion/tsconfig.json) | 相应研究目录脚本的 TypeScript/检查配置。 |
| [expansion/validate_expansion.py](expansion/validate_expansion.py) | 扩展文档、源码 hash、公开资料及脚本校验。 |
| [expansion/validation-results.json](expansion/validation-results.json) | 对应研究阶段的验证结果快照。 |
| [expansion/verification.md](expansion/verification.md) | 对应阶段实际检查、复现方法与未验证范围。 |

## expansion/sources/：论文和官方资料快照（19 个）

| 文件 | 用途 |
|---|---|
| [expansion/sources/ace.txt](expansion/sources/ace.txt) | 论文原始摘要快照；不是全文方法审计或论文复现。 |
| [expansion/sources/anthropic-context.txt](expansion/sources/anthropic-context.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [expansion/sources/anthropic-tools.txt](expansion/sources/anthropic-tools.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [expansion/sources/claude-memory.txt](expansion/sources/claude-memory.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [expansion/sources/claude-skills.txt](expansion/sources/claude-skills.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [expansion/sources/deepseek-cache.txt](expansion/sources/deepseek-cache.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [expansion/sources/deepseek-thinking.txt](expansion/sources/deepseek-thinking.txt) | 对应产品/主题的公开一手资料文本快照；用于限定范围的引用。 |
| [expansion/sources/gepa.txt](expansion/sources/gepa.txt) | 论文原始摘要快照；不是全文方法审计或论文复现。 |
| [expansion/sources/index.json](expansion/sources/index.json) | 来源 URL、抓取状态、时间及相关元数据索引。 |
| [expansion/sources/llmcompiler.txt](expansion/sources/llmcompiler.txt) | 论文原始摘要快照；不是全文方法审计或论文复现。 |
| [expansion/sources/lost-in-middle.txt](expansion/sources/lost-in-middle.txt) | 论文原始摘要快照；不是全文方法审计或论文复现。 |
| [expansion/sources/openai-deployment.md](expansion/sources/openai-deployment.md) | 通过 OpenAI Docs 获取的官方部署资料文本快照。 |
| [expansion/sources/react.txt](expansion/sources/react.txt) | 论文原始摘要快照；不是全文方法审计或论文复现。 |
| [expansion/sources/reflexion.txt](expansion/sources/reflexion.txt) | 论文原始摘要快照；不是全文方法审计或论文复现。 |
| [expansion/sources/rlm.txt](expansion/sources/rlm.txt) | 论文原始摘要快照；不是全文方法审计或论文复现。 |
| [expansion/sources/self-correction-limits.txt](expansion/sources/self-correction-limits.txt) | 论文原始摘要快照；不是全文方法审计或论文复现。 |
| [expansion/sources/self-refine.txt](expansion/sources/self-refine.txt) | 论文原始摘要快照；不是全文方法审计或论文复现。 |
| [expansion/sources/swe-agent.txt](expansion/sources/swe-agent.txt) | 论文原始摘要快照；不是全文方法审计或论文复现。 |
| [expansion/sources/test-time-compute.txt](expansion/sources/test-time-compute.txt) | 论文原始摘要快照；不是全文方法审计或论文复现。 |

## future-design/：未来能力设计（8 个）

| 文件 | 用途 |
|---|---|
| [future-design/README.md](future-design/README.md) | 未来定位、三个工作流与设计专题总入口。 |
| [future-design/capability-roadmap.md](future-design/capability-roadmap.md) | 18 个具体工作包、依赖、复杂度与分阶段接受标准。 |
| [future-design/competitive-position.md](future-design/competitive-position.md) | 首发竞争场景、竞品参照、比较层次与资格 gate。 |
| [future-design/design-contracts.md](future-design/design-contracts.md) | 目标架构和六类合同：Result、Context、原生状态、工作集、验证、执行。 |
| [future-design/evidence-review.md](future-design/evidence-review.md) | ZIP 导入、Node24 重跑、源码路径与设计约束映射。 |
| [future-design/frontier-experiments.md](future-design/frontier-experiments.md) | 8 类未来能力研究的机制、实验、反例和停用条件。 |
| [future-design/revalidate_pack.py](future-design/revalidate_pack.py) | 在独立副本重跑外部包；拒绝覆盖已有运行目录。 |
| [future-design/validate_documents.py](future-design/validate_documents.py) | 未来设计文档、证据与仅研究目录变更的检查。 |

## future-design/evidence/：本机复核结果（5 个）

| 文件 | 用途 |
|---|---|
| [future-design/evidence/document-validation.json](future-design/evidence/document-validation.json) | 设计文档链接、语法与范围检查记录。 |
| [future-design/evidence/import-and-revalidation.json](future-design/evidence/import-and-revalidation.json) | ZIP/hash、实际环境、命令退出码和重跑范围。 |
| [future-design/evidence/node24-cancellation-ablation.json](future-design/evidence/node24-cancellation-ablation.json) | Node24 取消四格消融；原型非生产修复。 |
| [future-design/evidence/node24-context-complexity.json](future-design/evidence/node24-context-complexity.json) | Node24 强制 Collapse 的计时与扫描工作量。 |
| [future-design/evidence/node24-module-probes.json](future-design/evidence/node24-module-probes.json) | Node24 的 21 条观察和 36 个协议组合；含已知合同违反。 |

## 本地资料：不随 Git 提交发布

以下路径相对于本研究根目录。它们在当前机器上可用；新克隆仓库没有这些资料时，属于预期情况，不应认为公开报告缺失。原始私有对话不混入公共资料快照。

| 本地位置 | 内容与作用 |
|---|---|
| `expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08.zip` | 用户提供的完整研究包，71,812 bytes；原件归档。 |
| `expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/` | 解压后的 33 个原始文件；32 个清单 hash 已核验。 |
| `expansion/data/research-roadmap-6a9f4985/README.md`、`intake-manifest.json` | 对话资料接收记录、来源、完整包补齐状态与本地清单。 |
| `expansion/data/research-roadmap-6a9f4985/conversation.txt` | 私有对话可见正文，不含侧栏其他对话或隐藏推理。 |
| 同目录 `research-report.preview.txt`、`invariants-and-roadmap.preview.txt` | 下载完整包之前保存的渲染正文；非 Markdown 原始字节。 |
| 同目录 `module-probes.json`、`cancellation-ablation.json`、`context-complexity.json` | 从附件预览保存的完整 JSON；已与 ZIP 对应内容核对。 |
| `expansion/data/repos/` | 七个竞品固定版本 checkout；revision 见 `expansion/code-evidence.json`。 |
| `expansion/data/share.html`、`share-messages.json`、`share-messages.txt` | 用户先前提供的公开分享对话原始页与提取正文。 |
| `expansion/data/web/` | 外部论文/官方页面原始响应，供 hash 复核。 |
| `future-design/data/pack-node24/` | 外部包的独立本机复跑副本与命令日志；不覆盖原件。 |
| 其他各级 `data/` | 实验数据库、临时工作区、原始采集等；以对应脚本和验证说明为准。 |

### 完整外部研究包逐文件清单

这些链接仅在原包已导入的本机可用。原始报告中的未执行项应保留；本机追加验证以 `future-design/evidence-review.md` 为准。

| 原包文件 | 类型 / 用途 |
|---|---|
| [baseline.json](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/baseline.json) | 固定版本和源码完整性元数据。 |
| [checksums.sha256](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/checksums.sha256) | 32 个交付文件的 SHA-256 清单。 |
| [claims.json](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/claims.json) | 各项研究结论的证据级别、限制与状态。 |
| [evals/analyze_pairs.py](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evals/analyze_pairs.py) | 配对比较与按任务族聚类 bootstrap。 |
| [evals/build_corpus.py](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evals/build_corpus.py) | 构建合成任务语料。 |
| [evals/episodes.jsonl](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evals/episodes.jsonl) | 36 个场景的任务清单；不是 36 个独立真实任务。 |
| [evals/experiment-protocol.md](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evals/experiment-protocol.md) | 真实模型评测输入、控制条件、判分与分析合同。 |
| [evals/families.json](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evals/families.json) | 12 个合成任务族，含参考解与隐藏检查；不得暴露给受测模型。 |
| [evals/fixture.py](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evals/fixture.py) | 工作目录生成、外部判分与夹具自检。 |
| [evals/real-model-preflight.json](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evals/real-model-preflight.json) | 原包真实模型 driver/配置尚未就绪的记录。 |
| [evidence/analysis-self-test.txt](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evidence/analysis-self-test.txt) | 原 Linux/Node22 实验或校验记录；非本机新运行数据。 |
| [evidence/cancellation-ablation.json](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evidence/cancellation-ablation.json) | 原 Linux/Node22 实验或校验记录；非本机新运行数据。 |
| [evidence/context-complexity.json](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evidence/context-complexity.json) | 原 Linux/Node22 实验或校验记录；非本机新运行数据。 |
| [evidence/fixture-validation.json](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evidence/fixture-validation.json) | 原 Linux/Node22 实验或校验记录；非本机新运行数据。 |
| [evidence/module-probes.json](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evidence/module-probes.json) | 原 Linux/Node22 实验或校验记录；非本机新运行数据。 |
| [evidence/research-corrections.md](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evidence/research-corrections.md) | 原 Linux/Node22 实验或校验记录；非本机新运行数据。 |
| [evidence/validation.json](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/evidence/validation.json) | 原 Linux/Node22 实验或校验记录；非本机新运行数据。 |
| [probes/calls.ts.prototype](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/probes/calls.ts.prototype) | 隔离探针、loader 或修复原型；不能直接视作生产补丁。 |
| [probes/calls.ts.prototype.diff](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/probes/calls.ts.prototype.diff) | 隔离探针、loader 或修复原型；不能直接视作生产补丁。 |
| [probes/cancellation-ablation.cjs](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/probes/cancellation-ablation.cjs) | 隔离探针、loader 或修复原型；不能直接视作生产补丁。 |
| [probes/load.cjs](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/probes/load.cjs) | 隔离探针、loader 或修复原型；不能直接视作生产补丁。 |
| [probes/measure-context.cjs](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/probes/measure-context.cjs) | 隔离探针、loader 或修复原型；不能直接视作生产补丁。 |
| [probes/run.cjs](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/probes/run.cjs) | 隔离探针、loader 或修复原型；不能直接视作生产补丁。 |
| [probes/scheduler.ts.prototype](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/probes/scheduler.ts.prototype) | 隔离探针、loader 或修复原型；不能直接视作生产补丁。 |
| [probes/scheduler.ts.prototype.diff](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/probes/scheduler.ts.prototype.diff) | 隔离探针、loader 或修复原型；不能直接视作生产补丁。 |
| [README.md](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/README.md) | 外部研究包入口、运行方法与证据边界。 |
| [reports/invariants-and-roadmap.md](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/reports/invariants-and-roadmap.md) | 原始中文研究报告或不变量/路线图。 |
| [reports/research-report.zh-CN.md](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/reports/research-report.zh-CN.md) | 原始中文研究报告或不变量/路线图。 |
| [sources/calls.ts](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/sources/calls.ts) | 参与实验的生产源码原始字节快照。 |
| [sources/context.ts](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/sources/context.ts) | 参与实验的生产源码原始字节快照。 |
| [sources/results.ts](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/sources/results.ts) | 参与实验的生产源码原始字节快照。 |
| [sources/scheduler.ts](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/sources/scheduler.ts) | 参与实验的生产源码原始字节快照。 |
| [sources/tokenizer.ts](expansion/data/research-roadmap-6a9f4985/lens-research-2026-09-08/sources/tokenizer.ts) | 参与实验的生产源码原始字节快照。 |

## 如何使用这些文件

- 阅读结论优先打开 Markdown；需要代码依据再查源码索引与对应 JSON。
- 复跑前先读所属目录的 README/verification：部分脚本会覆盖结果、依赖本地 checkout，或以 exit 0 表示采集完成而不是无缺陷。
- 旧验证记录保留当时环境和范围；新增导航文件不会把旧验证日期、计数或模型测试状态自动更新。
- 原始 ZIP、源码快照和旧环境数据保持原样；新实验放独立副本，避免新旧结果混淆。
