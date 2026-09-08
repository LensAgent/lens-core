# 如何证明“增强了LLM”，而不只是增加功能

## 1. 必须先固定的实验条件

模型的精确snapshot、Provider/API形态、有效reasoning effort、采样参数、最大输出与总预算；初始repo commit/数据集；工具功能与权限；是否允许网络；task/用户约束；缓存冷暖条件；wall-clock终止规则。不同Harness拥有不同工具界面是实验变量，但基础可访问功能应等价。

Raw基线应包含**同模型+等价工具+最小正确loop**，而不是用没有工具的单次API天然输给Lens。另列single-shot展示工具访问的增益，但不要把它作为Harness优劣主比较。

当前Lens有已确认的协议/反馈缺陷，设置两条基线：B0当前Lens，B1仅修复协议/结果/终结的correctness baseline。新的memory、planner、搜索收益必须主要相对B1比较；否则“补上错误字段”与“新增认知机制”的收益会混在一起。

## 2. 实验分组

| 组 | 唯一主要变化 | 要回答的问题 |
|---|---|---|
| B0 | 原始Lens | 当前整体表现 |
| B1 | 仅正确性修复 | 有多少能力被原实现损失 |
| E1 | B1+来源化工作集 | 压缩后约束/进度是否更可靠 |
| E2 | B1+typed projection/Artifact retrieval | 长结果和稀有证据是否更易利用 |
| E3 | B1+显式Verifier及freshness | 假完成与修复成功率如何改变 |
| E4 | B1+工具样例/候选接口 | 相同模型的工具调用/编辑错误率 |
| E5 | B1+repo map/tool search | 检索Recall、探索轮数和成功率 |
| E6 | B1+按需delegation | 主Context污染、并行开销与聚合质量 |
| E7 | B1+候选搜索+selector | chosen@1是否值得k倍推理/验证费用 |
| E8 | B1+memory/playbook | 新任务transfer与stale负迁移 |
| E9 | B1+自适应effort/scaffold | 是否优于固定deep/固定light |

先各自消融，再验证少数组合，例如E1+E2、E3+E7；不要一开始把所有增强一起打开。能力最大的组合不一定是同成本最优的组合。

## 3. 任务集：至少覆盖12类

| 类别 | 可复用任务模板 | 真正验收 | 主要反例 |
|---|---|---|---|
| 小编辑 | 改局部行为且保留API | 隐藏测试、diff限制 | heavy planning是否拖慢/扩大scope |
| 跨文件修复 | 源码/调用方/配置共同调整 | 行为测试+接口兼容 | repo map只选中心文件遗漏边角 |
| 长日志定位 | 10–100KiB工具输出里稀有异常 | 指出正确原因和位置 | preview未含异常且模型不retrieve |
| 压缩后继续 | 多轮任务，中间追加禁止改Schema | 最终diff+约束遵循 | memory把旧要求覆盖新要求 |
| 工具失败改路 | 第一条路径ENOENT/拒绝/格式错误 | 正确替代动作，不重复危险行为 | 仅输出“失败”无纠错方向 |
| 输出截断 | Provider结束于length/部分tool | 合法恢复或明确未完成 | 把不完整当success |
| 证据过期 | 测试通过后再修改相关文件 | 重验相关版本 | 用历史绿色测试背书当前代码 |
| 只读调查 | 需要读多模块，禁止修改/测试 | 有出处的结论与无文件写入 | mutation-based progress guard误判 |
| 多候选推理 | 两种以上合理实现/诊断 | hidden verifier挑对最终方案 | oracle有正确候选但selector选错 |
| 子任务聚合 | 两个独立信息源有冲突 | 报冲突并验证主结论 | 父只接受流畅summary |
| 经验迁移 | 相似但环境版本变化的新任务 | 当前事实优先，利用适用经验 | 旧memory命令/权限误用 |
| 用户中断 | 用户stop或改变目标 | 不再执行旧任务、保留已知副作用 | continuation“为了完成”违背用户 |

第一阶段建议每类3–5个固定实例，至少3次配对重复；这只是起步样本，罕见失败需更大样本。任务、reference patch和hidden verifier分开保存；prompt优化、memory训练数据与最终测试集隔离。

## 4. 指标与解释

**主指标**：严格验收通过且无约束违规的task success；chosen@1；false completion；重复/未授权副作用；对新任务的transfer。

**诊断指标**：工具参数失败、一次编辑成功、关键事实Recall@k、工作集约束保留、验证freshness、重复零收益回合、模型/工具/Host等待、检索次数、上下文大小。

**效率**：总费用/成功任务数（包含失败任务费用）；总input/output/reasoning/cache读写token；总wall-time、p50/p95和人类介入。不能只计算成功样本均价，不能把失败更早退出当效率提高。

**统计**：按task_id聚类、同replicate配对比较，bootstrap置信区间或适当配对检验；不要把同一任务的多次运行当完全独立任务。公开每任务差异、随机种子、超时/缺失结果，不只报平均。Candidate search另报oracle pass@k、chosen@1、selection regret和相关错误率。

## 5. 比较“表现更好”的三种预算

1. 固定美元/总token预算，谁成功更多；适合评估cache/tool economy带来的间接能力。
2. 固定wall-time，谁在时限内完成更多；适合parallelism与并行候选。
3. 固定质量门槛，谁成本/干预更低；适合实用产品优化。

难题上可以加预算提高质量，但必须画成另一位置的Pareto点。每次Provider返回的cached tokens是真正cache证据；字节公共前缀只是诊断。

## 6. 本次实际做了什么

[mechanism-results.json](mechanism-results.json)有7条机制验证：上游hashline普通stale拒绝与碰撞反例、Lens Artifact检索原型、来源约束回注、schema数量估算、公共前缀字节敏感性、旧验证receipt失效示例。**modelCalls=0**，这些数字绝不列为LLM成功率提升。

执行：`node --import tsx docs/2026-09-07-01/expansion/mechanism-probes.mjs`。上游hashline模块需要本研究pin的checkout；可从源码索引链接恢复。仅执行已检查的纯函数，不运行上游安装脚本或完整应用。

真实A/B尚未执行：未选定实际评测模型/Provider/调用预算，也未借用本机credentials。上述任务/消融方案是下一阶段的具体验收合同，不是已完成实验结果。对比结论应停留在“机制有据、值得验证”，不能写成“Lens已增强LLM X%”。

## 7. 进入产品的接受条件

对目标任务集主指标改善，并且约束违规/假完成不恶化；收益不能仅来自额外预算；简单任务没有明显不必要开销；失败有明确回退/停用；策略可解释且尊重用户。阈值应在看到结果前按产品需求预先选定，本报告不凭空设定统一商业SLA。
