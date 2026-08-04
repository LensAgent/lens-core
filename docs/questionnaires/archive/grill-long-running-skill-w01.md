---
mode: feature
wave: 1
stage: grill
created: 2026-07-27
status: processed
---
# 问卷 grill W01 · 「凝练 long-running-agent 成新 skill」提案压测

> 压测工件:用户提出的「新 skill 设计意图」——把全局 `long-running-agent` 规则凝练成一个新 skill,在 design-questionnaire LLD 阶段结束后询问是否触发(或上下文过长时由用户压缩上下文后手动触发),贴 Anthropic 原文链接,不需要初始化脚本。
>
> 原文:[long-running-agent/SKILL.md](/Users/miao/.claude/skills/long-running-agent/SKILL.md)(529 行) · Anthropic 文章 https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents
>
> **关键声明清单(压测对象)**:
>
> - **C1** 凝练 long-running-agent 规则成一个新 skill
> - **C2** 触发点 A:design-Q LLD 阶段结束后询问是否触发(自动提议)
> - **C3** 触发点 B:上下文过长时,用户压缩上下文后手动触发
> - **C4** 在新 skill 中贴上 Anthropic 原文链接
> - **C5** 明确不需要初始化脚本(init.sh / init.bat)
> - **C6(派生)** 新 skill 与现有 `~/.claude/skills/long-running-agent/` 的关系——替代 / 并存 / 原地瘦身?(未言明)
>
> 填写规则:
>
> 1. 每题勾选 `[x]`;默认单选,标「(多选)」可勾多个,选项数不限
> 2. ★ = 推荐选项,附推荐理由——但选择永远是你的,推荐只是 agent 倾向
> 3. 每题末尾 🤔 是逃生舱:勾了 = 我定不了 → agent 走降风险协议,绝不重问
> 4. 选项都不合适 → 在 ✍️ 自定义 后自由书写
> 5. 标「条件:Qn 选 X 才答」的是内联浅分支,条件不满足直接跳过
>
> 题目套用的压测维度(D1–D8)标在每题号后,便于处理时核对覆盖度。

---

## Q1. [D1 未言明假设] 「凝练」的具体含义与边界——凝练到什么程度?   [落盘: 处理报告 · 工件修订建议(新 skill scope 定义)]

工件说「凝练成一个 skill」,但 long-running-agent 原文 529 行,含完整的 JSON 示例、会话流程、恢复策略。「凝练」是删篇幅、还是提纯规则、还是只删一个部件?

- [X]  A. 篇幅瘦身 + 重组:保留全部核心规则(增量工作 / feature_list / progress / passes:true / Git 整洁 / 恢复策略),只删初始化脚本 + 压缩冗长示例,篇幅减约 40%–50%  ★推荐 —— 规则完整性不丢;加载 token 实降;删的是重复示例不是规则;满足 C5 同时保留 C1 的「凝练」本意
- [ ]  B. 提纯为精简卡片:只留最核心几条原则(增量、passes:true、整洁状态),feature_list / progress 的结构改为「按需引用原文链接」 —— 更短,但 skill 自载不足以让 Agent 独立执行,需频繁外链
- [ ]  C. 原样搬运 + 仅删初始化脚本 + 贴链接 —— 最省事,但「凝练」名不副实,token 成本未降,等于只做 C4+C5
- [ ]  🤔 我定不了 → 推迟/降风险

- ✍️ 自定义: __________

---

## Q2. [D1 未言明假设] 原文「初始化代理 / 编码代理」两角色去留?   [落盘: 处理报告 · 工件修订建议]

出题依据(D1,已核实):long-running-agent §2 用「初始化代理」+「编码代理」两角色组织(原文 L26–29),§5 分别给两套启动流程。用户要去掉初始化脚本(C5),但「初始化代理」职责不止写 init.sh——它还承担创建 feature_list.json、claude-progress.txt、Git 初始化、目录结构(§5 L243–280)。去掉脚本 ≠ 去掉角色,需明确。

- [X]  A. 去掉「初始化代理」角色,合并为单一「会话启动检查」流程:首会话与后续会话共用一份 checklist(读 progress/feature_list/git log → 选功能 → 实现 → 测试 → 更新)  ★推荐 —— 去掉初始化脚本后两角色界限已模糊;单一流程更适配「design-Q 衔接 → 直接进实现」的定位;原两角色本就是同一 Agent 的两次会话,非真两代理
- [ ]  B. 保留两角色措辞,但「初始化代理」职责改为「design-Q LLD 收尾时承接 feature_list 种子初始化」 —— 与 design-Q 衔接语义更顺;但「两代理」措辞误导(实际是同 Agent 跨会话)
- [ ]  C. 保留两角色原样,只删 init.sh/init.bat 创建步骤 —— 最小改动,但「初始化代理」仍要做 Git init/目录结构,与新 skill「衔接 design-Q」的定位重叠且职责不清
- [ ]  🤔 我定不了 → 推迟/降风险

- ✍️ 自定义: __________

---

## Q3. [D2 单向门] 把触发钩子写进 design-Q,会不会耦合实现期职责、成为单向门?   [落盘: 处理报告 · 工件修订建议 + 若判单向门 → OPEN-DECISIONS]

出题依据(D2/D7,已核实):design-Q 是**用户级全局 skill**(`~/.claude/skills/design-questionnaire/`),被多个项目复用(lens-core、c-games、cpp-games 及未来的 Tau)。在它的 LLD 收尾写「询问是否触发新 skill」,等于把**实现期约束**嵌进**设计期工具**。CONTEXT「Skill / MCP source priority」+ 用户级 skill 全局生效——改动影响所有用 design-Q 的项目,且 design-Q 收尾**已有** grill-Q 与 delegate 两个衔接(见 Q11),再加一个 = 三连问。

- [X]  A. 不改 design-Q:新 skill 独立、手动触发为主;design-Q 收尾报告仅在「衔接提示」列一行「长期实现可调用 long-running skill」  ★推荐 —— 保持 design-Q 的「设计期工具」纯净性;衔接是提示而非钩子,零耦合;新 skill 落点与 long-running-agent 同位(见 Q8),手动入口常在
- [ ]  B. 在 design-Q 收尾加可选钩子(同既有 grill-Q 衔接机制),AskUserQuestion 提议一次 —— 与既有衔接同构、体验一致;但收尾提议变三连问(Q11),且 design-Q 耦合实现期职责
- [ ]  C. 把新 skill 触发写成 design-Q 的强制步骤 —— 耦合最深,design-Q 不再是纯设计工具;且强制违背「AI 执行、人决策」铁律
- [ ]  🤔 我定不了 → 推迟/降风险

- ✍️ 自定义: __________

---

## Q4. [D2 单向门] 新 skill 与现有 long-running-agent 的关系——替代 / 并存 / 原地瘦身?(C6)   [落盘: 处理报告 · 工件修订建议 + 若单向门 → ADR/OPEN-DECISIONS]

出题依据(D2/D7,已核实):`~/.claude/skills/long-running-agent/` **已存在**(529 行)。grep 全 lens-core 仓库无任何引用,但它是用户级全局 skill,可能被其他项目(c-games / cpp-games)隐性依赖。「凝练成一个 skill」(C1+C6)未说明与现有的关系,这是工件最大的歧义点。

- [X]  A. 原地瘦身:直接改 long-running-agent 本体(删初始化脚本、贴链接、压缩示例),不另建新 skill  ★推荐 —— 避免两 skill 职能重叠 90% 导致触发歧义(D4);凝练产物就是 long-running-agent v2;零并存成本;原有引用不断裂
- [ ]  B. 新建 skill + 废弃 long-running-agent:新 skill 取代旧 skill,旧 skill 移入 waste/ —— 单向门(其他项目隐性依赖断裂),需先排查依赖;且新名要重新被记住
- [ ]  C. 并存:新 skill 是「design-Q 衔接版」,long-running-agent 保留为「独立手动版」 —— 职能重叠 90%,用户/Agent 不知该用哪个(D4 触发歧义),维护两份会漂移
- [ ]  🤔 我定不了 → 推迟/降风险

- ✍️ 自定义: __________

---

## Q5. [D3 替代方案] 是否考虑过非 skill 形态的替代路径?   [落盘: 处理报告 · 工件修订建议]

工件默认「凝练成一个新 skill」。但 lens-core 本体已有工程纪律载体(AGENTS.md / workflow.md),是否权衡过非 skill 路径?

- [X]  A. 维持 skill 形态(配合 Q4-A 原地瘦身):long-running-agent 的规则是**跨项目通用**的实现期纪律,不属于任何单一项目,skill 是正确载体  ★推荐 —— skill 形态天然跨项目;c-games / cpp-games / Tau 都要复用;放项目级会让其他项目无法用
- [ ]  B. 并入 lens-core 的 workflow.md / AGENTS.md(项目级约定) —— 只对 lens-core 生效;dogfood 项目无法复用;且 lens-core 本体仍在设计期,实现期约定暂无用武之地(见 Q8)
- [ ]  C. 不落任何文件,作为对话期口头约束 —— 无持久载体,跨会话失效,直接违背「长时间运行」初衷
- [ ]  🤔 我定不了 → 推迟/降风险

- ✍️ 自定义: __________

---

## Q6. [D4 失败模式] 上下文压缩后手动触发(C3),新 skill 怎么知道 feature_list 该列什么?   [落盘: 处理报告 · 工件修订建议(机制设计)]

出题依据(D4,已核实):用户 C3 说「上下文过长时由用户压缩上下文后手动触发」。design-Q 三阶段(vision+hld+lld)跑完上下文巨大,Claude Code `/compact` 后,会话里的 feature 拆分、DoD、接口契约等决策细节可能被摘要丢弃。新 skill 启动时若依赖会话上下文,就会信息缺失。

- [X]  A. 新 skill 不依赖会话上下文,从**落盘文件**重建:读 VISION/HLD/LLD 文档 + design-Q 归档问卷 + LLD 的阶段拆分骨架(L1)反推 feature_list  ★推荐 —— 落盘文件是 source of truth,与上下文压缩与否无关;long-running-agent §5 编码代理流程本就是「先读 progress/feature_list/git log」(L287–298),机制自洽
- [ ]  B. design-Q LLD 收尾时强制落盘一份 feature_list.json 种子(从 LLD 阶段拆分生成),新 skill 加载即用 —— 桥接设计期→实现期、零上下文依赖;但要在 design-Q 加产出(与 Q3-A 的「不改 design-Q」联动冲突,需取舍)
- [ ]  C. 要求用户压缩前先让新 skill 加载,或干脆不压缩 —— 把上下文管理负担推给用户,与 C3「压缩后触发」初衷矛盾
- [ ]  🤔 我定不了 → 推迟/降风险

- ✍️ 自定义: __________

---

## Q7. [D4 失败模式] 用户拒绝触发 / 跨会话遗忘——skill 会不会形同虚设?   [落盘: 处理报告 · 工件修订建议(触发契约)]

出题依据(D4):若 C2「LLD 后询问」被用户拒绝,或 C3「手动触发」被遗忘,新 skill 在实现期无人调用,等于不存在。long-running-agent 当前可能就处于这种状态(lens-core 全仓库零引用,R4)。

- [X]  A. 触发契约明确:「design-Q LLD 收尾仅提示一次(可拒绝),实现期不再自动提议;用户随时可 `/skill` 或自然语言手动调用」  ★推荐 —— 拒绝即跳过,尊重用户判断(铁律 1);手动入口常在,拒绝不让 skill 形同虚设;与 Q3-A「不改 design-Q、仅提示」自洽
- [ ]  B. 拒绝后在实现期首次创建 feature_list 时再提议一次 —— 二次提议有「换个说法逼问」嫌疑,违背逃生舱精神(用户已拒绝一次)
- [ ]  C. 不设任何自动提议,纯手动 —— 最简,但跨会话遗忘风险最高(尤其新项目)
- [ ]  🤔 我定不了 → 推迟/降风险

- ✍️ 自定义: __________

---

## Q8. [D5 盲点] 新 skill 落点——用户级全局 vs lens-core 项目级?   [落盘: 处理报告 · 工件修订建议 + 可能 OPEN-DECISIONS]

出题依据(D5,已核实):long-running-agent 现在在**用户级全局**(`~/.claude/skills/`)。新 skill 若放 lens-core 项目级(`.claude/skills/`),只对 lens-core 生效;若放用户级全局,则随用户走、不属于 lens-core 仓库。lens-core 本体是设计期(未进入长期实现),真正用户是 dogfood 项目(c-games / cpp-games)及未来的 Tau。

- [X]  A. 用户级全局(与 long-running-agent 同位)  ★推荐 —— 实现期约束跨项目通用;配合 Q4-A 原地瘦身就是这一位;c-games / cpp-games / Tau 都要复用;放项目级其他项目无法用
- [ ]  B. lens-core 项目级 —— 只对 lens-core 生效,但 lens-core 本体还在设计期,长期实现约束无用武之地;与 skill 通用性矛盾
- [ ]  C. 同时放两处 —— 维护两份,漂移风险,违反单源
- [ ]  🤔 我定不了 → 推迟/降风险

- ✍️ 自定义: __________

---

## Q9. [D7 与现实矛盾] feature_list+passes 与 lens-core Progress/Traceability 职能重叠,如何分工?   [落盘: 处理报告 · 工件修订建议 + CONTEXT 术语澄清]

出题依据(D7,已核实):long-running-agent 的核心机制 `feature_list.json` + `passes:true`(只有通过端到端测试才标记完成)与 lens-core 既有领域概念职能重叠:

- **Progress domain**(od-eng-mastery-mvp M6):Run 内 Agent 维护的实时 checklist(step: pending/in_progress/completed),用户可见可干预。
- **Traceability 三段链**(M2):Requirement→Change→Verification,可追溯验证事实。
  两者都是 lens-core 产品的 domain 概念。新 skill 的 feature_list+passes 是**开发流程**产物,若不声明边界,用户在 lens-core 项目用新 skill 时会混淆「skill 的 feature_list」与「产品的 Progress/Traceability」。

- [ ]  A. 在新 skill 加一节「与 lens-core 既有概念的关系」:声明 feature_list/passes 是**实现期开发流程产物**,与 lens-core 产品的 Progress domain / Traceability 三段链**正交**(开发流程约束 vs 产品 domain);Git 规范只写「遵循项目既有 AGENTS.md/workflow.md 约定」不重写  ★推荐 —— 一节声明成本极低,化解 D8 术语混淆;同时处理 R2/R3 的 Git 规范遮蔽风险(用户级 skill 优先级高于项目级,重写会遮蔽 AGENTS.md)
- [X]  B. 不声明,让两套概念各自存在 —— 用户/Agent 在 lens-core 项目用新 skill 时会混淆 feature_list 与 Progress
- [ ]  C. 删除 feature_list/passes,只保留增量工作 + Git 整洁等通用规则 —— 躲避重叠,但丢了 long-running-agent 最核心的「测试验证才标记完成」机制(C1 凝练反而丢精华)
- [ ]  🤔 我定不了 → 推迟/降风险

- ✍️ 自定义: __________这个skill最终不只是为lens服务；lens是一个平行项目，现在重点开发父目录中的tau项目

---

## Q10. [D6 可验证性] 「凝练成功」与「触发生效」的判据是什么?   [落盘: 处理报告 · 工件修订建议(DoD 具体化)]

工件说「凝练」但未给成功判据(D6 空话风险)。怎么验证新 skill 比原 skill 更好用?触发机制(C2/C3)怎么验证真的生效、不是写了没人用?

- [X]  A. 凝练 DoD(全可机械检查):① 核心规则全部保留(增量/feature_list/progress/passes/整洁,可对照清单勾);② 篇幅较原文减 ≥40%(行数可测);③ 初始化脚本完全移除(grep 零命中 init.sh/init.bat);④ 原文链接在显眼位置。触发 DoD:design-Q 收尾报告(若 Q3 选 B)含「已提议」行 / 手动入口在 skill 列表可搜到  ★推荐 —— 全部可机械检查,非主观空话
- [ ]  B. 仅凭主观「读起来更简洁」 —— 不可检查,无法判定完成(D6 空话)
- [ ]  C. 跑一次 dogfood(在 c-games 下一阶段实现用新 skill)验证 —— 验证力最强但成本高;作为可选增强,不作为必需 DoD
- [ ]  🤔 我定不了 → 推迟/降风险

- ✍️ 自定义: __________不设篇幅减少的硬性指标，应完整保留核心纪律和规则

---

## Q11. [D7 与现实矛盾] 与 design-Q 既有衔接钩子(grill-Q + delegate)叠加,怎么收尾?   [落盘: 处理报告 · 工件修订建议(design-Q 衔接契约)]

出题依据(D7,已核实):design-Q SKILL.md 现有衔接——L74 **delegate 衔接**(卡 vision 阶段闸门)+ L77 **grill-Q 衔接**(LLD 收尾后提议压测)。若新 skill 也卡 LLD 收尾(C2),用户在 LLD 完成后遭遇:① grill-Q 提议;② long-running skill 提议。叠加 vision 闸门的 delegate = design-Q 跨三处衔接。注:本题仅在 Q3 选 B(加钩子)时实质生效;Q3 选 A 则本题为「提示行的措辞」,仍需答。

- [ ]  A. 合并提议:design-Q 收尾用**一次** AskUserQuestion(多选)同时问「压测?长期实现衔接?」,不逐个弹  ★推荐 —— 一次闸门问完,避免多连问疲劳;与 design-Q 既有「收尾」语义一致;尊重用户「一次决策多个相关选项」的效率
- [ ]  B. 新 skill 提议挪到 grill-Q 压测**之后**(压测完→修设计→再提议实现衔接) —— 时序更合理(设计稳定后才衔接实现),但拉长收尾链,且 grill-Q 也可能拒绝
- [ ]  C. 各自独立提议,接受多连问 —— 实现最简,但用户体验差,且都是「要不要做 X」同构问题
- [ ]  🤔 我定不了 → 推迟/降风险

- ✍️ 自定义: __________design Q 问 grill Q 被拒后则问是否long running agent，否则在grill Q后再问

---

## Q12. [D8 术语一致性] 「压缩上下文 / 初始化代理 / 命名」与 CONTEXT 术语对齐   [落盘: CONTEXT.md + 工件修订建议]

出题依据(D8,已核实):工件用词需与 CONTEXT 定义对齐,三处需明确:

1. **「压缩上下文」**(C3):Claude Code 的 `/compact` vs lens-core **Compression** domain(CONTEXT L71:Effective Context 接近 provider 限制时生成结构化摘要)。新 skill 文档用哪个语义?
2. **「初始化代理」**(Q2 派生):去掉初始化脚本后(C5),这个角色名是否还保留?
3. **命名**:用户措辞「长时间运行智能体」 vs 现有 skill 名 `long-running-agent` vs lens-core 的 Run/Agent lifecycle —— 新 skill 命名对齐哪个?

- [X]  A. 新 skill 统一用 **Claude Code 语境术语**:「压缩上下文」= Claude Code `/compact`(非 lens-core Compression domain);命名保留 `long-running-agent`(配合 Q4-A 原地瘦身);「初始化代理」按 Q2 选择调整  ★推荐 —— 新 skill 是用户级开发工具,属 Claude Code 语境,不是 lens-core 产品 domain;混用 lens-core 术语会造成 D8 冲突(Compression 是产品概念)
- [ ]  B. 新 skill 显式对齐 lens-core Compression 术语 —— 语义错位:新 skill 的「压缩上下文」是 Claude Code 操作,lens-core Compression 是产品 domain,两者不同层
- [ ]  C. 不区分,沿用原文措辞 —— 在 lens-core 项目用新 skill 时产生术语冲突(D8),用户看到「压缩」不知指哪个
- [ ]  🤔 我定不了 → 推迟/降风险

- ✍️ 自定义: __________

---

## 补充声明

<任何想补充的话:新需求、对工件原意的澄清(尤其是 C6 新 skill vs 现有 long-running-agent 的真实关系)、范围调整、临时想到的风险……没有就留空。agent 处理时必读>

---

## 处理报告摘要（2026-07-28 处理并归档）

**最终裁决（逐题）**：Q1-A Q2-A Q3-A(被Q11覆盖) Q4-A Q5-A Q6-A Q7-A Q8-A Q9-B+自定义 Q10-A+自定义 Q11-自定义 Q12-A。

- **核心方向**：原地瘦身 `long-running-agent`（非新建/并存，C6 定论）；用户级全局通用 skill；删初始化脚本 + 贴 Anthropic 原文链接；核心纪律完整保留（**不设篇幅硬指标**，Q10 自定义修正 Q1/Q10 的"减 ≥40%"）；两角色 → 单一「会话启动检查」流程；会话启动从落盘文件重建 feature_list（不依赖会话上下文）；术语统一 Claude Code 语境、保留原名。
- **design-Q 衔接（Q3/Q11 张力已裁决）**：用户单点裁决 = **按 Q11 主动衔接**（覆盖 Q3-A）——design-Q 收尾在 grill-Q 之后弹问 long-running skill（grill-Q 拒→紧接问；接受→压测后再问）；提示一次、可拒绝、手动入口常在。
- **Q9 盲点修正**：skill 是通用工具服务 Tau 等多项目，本体**不**写"与 lens-core Progress/Traceability 分工"特化节。压测承认 Q9-A 推荐基于"skill 主要服务 lens-core"的错误假设，由用户自定义修正。
- **落盘去向**：决策对象是用户级全局 skill（`~/.claude/skills/`），不属于 lens-core 仓库 → **不进 lens-core ADR/OPEN-DECISIONS/CONTEXT**（错位）。工件修订建议全部进 lens-core [TODO.md](../../../TODO.md)「long-running skill 凝练」区块（5 条修订项，追踪用，工件修订由人发起）；Tau 定位信息落 memory `project-tau.md`（补"平行项目 + Tau 重点 + skill 通用"）。
- **覆盖度**：D1–D8 全覆盖（D1×2, D2×2, D3×1, D4×2, D5×1, D6×1, D7×2, D8×1）；关键声明 C1–C6 全审视；动态盲点清零；零逃生舱。
- **异常**：Q9 选 B 但自定义理由更深（按自定义诠释）；Q11 未勾选项 + 清晰自定义（按自定义为准）；Q10 选 A + 自定义局部修正（删篇幅硬指标）；Q3 vs Q11 跨题矛盾经单点裁决解决。
- **终止**：单波收束，无下一波（覆盖度判据全满足）。
