# TODO

> 行动项追踪：问题 → 行动 → 核验时机。懒创建（2026-07-25,grill-questionnaire W01）。

## 决策权下放试点（来源：grill-ai-decision-delegation-w01，2026-07-25）

- [ ] 制定首版「可下放决策类」白名单 → 行动：起草清单（首版候选：文件命名、版本号递增、commit message 措辞、格式排版、TODO 条目化、问卷归档操作）→ 人逐类审查确认 → 落 CLAUDE.md/AGENTS.md 或独立治理文件 → 核验：下放首次在真实任务中使用前。**草案已出**：用户级 skill `delegate` 模板 `~/.claude/skills/delegate/templates/delegation-template.md`（D1–D5），待人审查
- [ ] 制定「永不下放清单」（安全关键代码与配置、合并/发布签字、VISION 修订、权限/Policy 变更、删除类操作）→ 行动：起草 → 人逐行审（安全边界）→ 与白名单同文件落盘 → 核验：同上。**草案已出**：同上模板「永不下放清单」节，待人逐行审
- [ ] 修订 CLAUDE.md/AGENTS.md 铁律第 1 条措辞与 workflow.md §2 分工表，加入决策类下放条款 → 行动：起草修订 → 人逐行审（治理文件变更）→ 核验：试点正式启动前；V-PRIN-001 不动。**等待 dogfood 反馈**（od-decision-delegation Revisit when ①，反馈前不固化进铁律正文）
- [ ] 设计独立 skill 承载下放机制（白名单查阅、留痕写入、整体紧急开关、preview 级文档生成）→ 行动：skill 设计（可走 design-questionnaire）→ 核验：skill 首次 dogfood 前。**草案已出**：`~/.claude/skills/delegate/`（SKILL.md + templates/ + DESIGN.md），待人审查
- [x] dogfood round 1（设计期）：cpp-games 跑完 vision→hld→lld→grill 五波 → 反馈已压测（grill-delegate-dogfood-w01）并落 [od-decision-delegation](./docs/OPEN-DECISIONS.md#od-decision-delegation)。**关键发现：delegation-log 0 条，决策面错位——设计期减负主路径改为 preview 预答层 + 问卷收敛，白名单待实现期验证**
- [ ] 修订 design-questionnaire（工件修订由人发起）→ 行动：①「探索与验证」加环境现实验证子步骤（只读命令实测工具链/依赖/路径，证据入出题依据）② 主流程加 preview 强制步骤（预答层、与每阶段 W01 同时交付、覆盖清单检查存在性）③ 写入 delegate 调用契约（init 起草可早、激活在 vision 闸门）④ preview 术语单源 → 起草 → 人审 → 核验：下轮设计期 dogfood 前。**修订已落盘**（2026-07-25：SKILL.md 四处 + QUESTIONNAIRE-FORMAT.md 规则 13/模板 + PROCESSING-RULES.md 预答解析/统计），待人审
- [ ] 修订 delegate（工件修订由人发起）→ 行动：preview 节改为引用 design-Q；DESIGN.md 记 dogfood round 1（空日志根因、放权时机契约化、度量四项）→ 起草 → 人审 → 核验：同上；grill-Q/retro-Q 的 DESIGN.md 记引擎漂移声明。**修订已落盘**（2026-07-25：SKILL.md preview 节/description + DESIGN.md G6 superseded/G9/G10/Dogfood round 1；grill-Q 与 retro-Q DESIGN.md 漂移声明已记），待人审
- [x] dogfood round 2（c-games 设计期 + stage0 实现）→ 反馈已压测（grill-skill-improvements-w01）并落 [od-decision-delegation](./docs/OPEN-DECISIONS.md#od-decision-delegation) Dogfood round 2。**关键发现：delegation-log 文件不存在（留痕漏执行），P8「D7 可行」降级为「初步信号」；preview 预答率 ~100%（观察点）；D7 待 round 3（阶段 4 EntityKind + 留痕数据）**
- [x] skill 修订打包（来源 grill-skill-improvements-w01 Q6+Q7+Q8+Q9+Q10）→ **修订已落盘**（2026-07-27）：① design-Q SKILL 环境验证强化为「凡外部依赖必实测编译链接 + init 最小程序」（M1/Q9）② grill-Q GRILL-SKELETON D7 + SKILL 模式判定补绿地子模式（M2）③ retro-Q SKILL 五源补非 git 降级（M3）④ grill-Q DESIGN.md 补 Q15 绿地内部一致性案例（M5）⑤ delegate 模板加 D7 候选行默认 disabled + DESIGN.md G11 记 c-games 案例（M4/Q7）⑥ delegate SKILL 加 log 存在性检查 + DESIGN.md G12（Q8）⑦ grill-Q/retro-Q/delegate 三方漂移声明更新为 W00 语义（Q10），均声明「本 skill 不用 preview，不同步为设计」。待人审
- [ ] c-games 补建 delegation-log + 事后补录 stage0 D7 决策（Q1-A）→ 行动：从 games/ 代码、TODO、对话还原，补录条目标注「事后恢复」→ 核验：c-games 进入下一阶段前
- [ ] c-games 报告 P8 定性修正（Q4-A）→ 行动：dogfood-skill-improvements_v1.md P8「可行」改为「初步信号，证据不足，待 log 补齐 + 阶段 4 EntityKind 检验」→ 核验：报告下次修订时
- [ ] c-games TODO 外溢项勾销（Q5-A）→ 行动：retro-Q 暂不同步 W00（复盘场景决策密度低，preview 价值不抵复杂度），TODO 该项标「暂不同步 + 理由」勾销 → 核验：即时
- [ ] 优化问卷出题（Q1 双轨之另一轨）→ 行动：后续 design-Q/grill-Q 波次削减低价值题、提高 ★推荐质量与 preview 直观性 → 核验：下一次问卷处理报告

## long-running skill 凝练（来源：grill-long-running-skill-w01，2026-07-27）

> 工件：用户提案「凝练全局 long-running-agent 规则成新 skill，design-Q LLD 收尾或手动触发，贴原文链接，不要初始化脚本」。压测裁决：**原地瘦身 long-running-agent（非新建/并存），用户级全局，通用工具服务 Tau 等多项目**。修订对象是用户级 skill（`~/.claude/skills/`），不属于 lens-core 仓库；此 TODO 仅作追踪。
>
> ✅ **Q3/Q11 张力已裁决（2026-07-28）**：用户单点裁决 = **按 Q11 主动衔接**（覆盖 Q3-A）。

- [x] long-running skill 凝练打包 → **修订已落盘**（2026-07-28）：① `long-running-agent/SKILL.md` 原地瘦身（529 行 → 约 290 行，自然减重不设硬指标）——删 init.sh/init.bat 与「初始化代理/编码代理」两角色、合并为单一「会话启动检查」流程（Q2-A）、压缩冗长示例、保留全部核心纪律（增量/feature_list/progress/passes:true/整洁/恢复）、顶部显眼贴原文链接；② 加 §5.3「从落盘文件重建上下文」机制（读 VISION/HLD/LLD + 归档问卷反推 feature_list，不依赖会话上下文，Q6-A）；③ 加 §5.4 + §7「与 design-Q 衔接 / 触发契约」（grill-Q 后提议、可拒、手动入口常在，Q7-A+Q11）；④ 顶部声明「通用开发工具，不绑特定项目」+ Git 规范「优先项目约定、缺省才 Conventional Commit」（Q9-B+自定义、不写 lens 特化节）；⑤ 术语统一 Claude Code 语境（`/compact`、保留原名，Q12-A）；⑥ `design-questionnaire/SKILL.md` 收尾节追加「long-running-agent 衔接（grill-Q 之后）」条目。**待人审** → 核验：① grep long-running-agent/SKILL.md 零命中 init.sh/init.bat/初始化代理/编码代理；② 核心规则清单对照全勾；③ design-Q SKILL.md 收尾含 long-running 衔接条目；④ 手动入口在 skill 列表可搜

## grill-Q 收尾主动询问执行（来源：用户指令 2026-07-28）

> 工件：用户要求 grill-Q 压测完后**主动询问是否执行修订**（参照 grill-with-docs 的主动决策风格），而非输出完成清单后静默等待用户说"开始修改"。修订对象是用户级 skill（`~/.claude/skills/grill-questionnaire/`），不属于 lens-core 仓库；此 TODO 仅作追踪。

- [x] grill-Q 收尾主动询问执行 → **修订已落盘**（2026-07-28）：① `grill-questionnaire/SKILL.md` 铁律 2 措辞微调——「工件修订由人发起——发起机制是收尾时主动询问是否执行（见第 5 步，参照 grill-with-docs），用户授权后才落地，询问本身不等于替改」，澄清「询问 + 授权 = 人发起」不违反「不替改工件」；② 第 5 步收尾加「主动询问是否执行修订」步骤——完成清单输出后**不静默等待**，立即 AskUserQuestion 问「是否执行压测产出的修订决定？」，选项：① 立即执行全部 ② 选择性执行（用户指定条目）③ 暂不执行（处理报告 + TODO 已留痕）④ 🤔 不确定 → 降风险（列出最可逆切片先做）；③ `grill-questionnaire/DESIGN.md` 已知风险表「压测发现无人修订工件」缓解措施补「第 5 步收尾主动询问是否执行修订」。**待人审** → 核验：① SKILL.md L17 铁律 2 含「发起机制是收尾时主动询问」；② L72 第 5 步含「主动询问是否执行修订」+ 四选项；③ DESIGN.md 风险表含新缓解措施

## 开发经验方法论 v2 生成（来源：grill-dev-exp-v1-w01，2026-07-28）

> 工件：v1 方法论母本（`docs/reference/以信息为核心的Claude code AI native开发经验_v1.md`）。压测产出 14 项 v2 修订建议。v2 独立成文（不依赖任何文档），与 v1 并存（v1 保留原位作历史母本）。归档问卷：`docs/questionnaires/archive/grill-dev-exp-v1-w01.md`。

- [x] v2 方法论生成 → **已落盘**(2026-07-28):`docs/reference/以信息为核心的Claude code AI native开发经验_v2.md`(825 行,独立成文,14 项修订全落地;v1 752 行)+ reference/README.md 更新(v2=current/v1=历史)+ 问卷归档 `archive/grill-dev-exp-v1-w01.md`。核验:① 独立成文(grep 零外部依赖引用,2 处「详见」均为 v2 内部章节/附录引用);② 关键术语覆盖(delegate 23/双支柱 4/环节闭环 6/横切 6/feature_list 7/passes 10/失败模式 4 条各 2);③ README v2=current 标注;④ v2(825) > v1(752)。原行动记录:按处理报告 14 项修订建议生成 `docs/reference/以信息为核心的Claude code AI native开发经验_v2.md`，核心结构：① §2 双支柱（信息 + 驾驭工程=AI+软件工程，含两条被否决项）；② §5 主骨架=5 环节闭环（design-Q→grill-Q→dogfood→retro-Q→long-running）+ **delegate 横切环节**，每环节内部展开具体流程（vision/hld/lld + preview W00 / grill D1–D8 / dogfood / retro 四节 / feature_list+passes:true），grill-Q/dogfood/retro 可任意环节插入，v1 6 阶段降级为 SDLC 映射表；③ v2 独立成文（无「详见 SKILL.md」式依赖引用）；④ §6 Grill 分两族（批量问卷 + 单点深钻）+ 演进说明 + 决策下放小节；⑤ §8.5 上下文层级加第 5 层 Skill；⑥ §9.2 skill 家族分类表（MCP 仅作外部工具提及，不展开）；⑦ §5 实现期 long-running 核心纪律 + §8.6 改引用落盘重建；⑧ 元原则失败模式表补 4 条（问卷形式主义/dogfood 走过场/long-running 假绿/引擎漂移）；⑨ §11 清单法 + passes:true 互补；⑩ 术语演进表（Grill 家族分化/构想→VISION/复盘→retro-Q/分阶段→LLD）；⑪ reference/README.md 更新 v1=历史母本/v2=current → 人审 → 核验：① v2 独立成文（grep 无「详见」「见 SKILL.md」式依赖引用）；② 14 项修订逐项对照；③ 术语演进表覆盖 4 组术语漂移；④ delegate 作为横切环节出现；⑤ 每环节子流程展开（非只有环节名）
