# Grill-with-docs(团队分发版)

> 结构化追问方法论:把计划 / 设计 / 决策烤透——逐支走设计树,锐化术语,即时沉淀文档。卡住时把决策变安全,不逼你决定。
> **无论你用哪个 AI 工具都能用。**

## 各工具怎么自动获得这套方法论(克隆仓库即生效)

| 工具 | 默认入口 / 存放位置 | 本仓库 |
|------|--------------|--------|
| **Codex(OpenAI)** | 根 `AGENTS.md` + `.agents/skills/grill-with-docs/` | ✅ 项目级 Skill 自动发现 |
| **Claude Code** | `.claude/skills/grill-with-docs/` | ✅ 项目级 Skill 自动发现 |
| 其他 AI(Cursor / Copilot / 网页 AI) | 无统一自动机制 | 手动贴 METHOD.md |

## 你用哪个工具?

### Codex(OpenAI)用户
Codex 进入仓库时**自动加载根目录 `AGENTS.md`**,并扫描 `.agents/skills/` 下的项目级 Skill。直接对 Codex 说:**"用 grill 方法论审我的 X 计划"**——它会按任务匹配并加载 Codex 版 Skill,同时读取 [METHOD.md](./METHOD.md)。**零安装**。
> 想跨项目用,把 `AGENTS.md` 里的 Grill 段落并入你的 `~/.codex/AGENTS.md`。
> 当前 Codex 版 skill 位于 `.agents/skills/grill-with-docs/`,由 Codex 自动发现并按需加载。

### Claude Code 用户
本仓库把 Claude 版 grill-with-docs 放在 `.claude/skills/grill-with-docs/`,属于 Claude Code 默认的项目级 Skill 自动发现路径。克隆后即可按需加载;显式调用方式为:

```
/grill-with-docs  你的计划或问题
```

想跨项目用,把 `.claude/skills/grill-with-docs/` 复制到你的 `~/.claude/skills/grill-with-docs/`。

### 其他 AI(Cursor / Copilot / 网页 ChatGPT 等)
读 [METHOD.md](./METHOD.md),把它(连同 `.agents/skills/grill-with-docs/` 下的三个 `-FORMAT.md`)贴进你 AI 的"自定义指令 / 上下文",然后说:**"用这套方法论 grill 我关于 X 的计划"**。

### 无 AI / 和人配合
把 [METHOD.md](./METHOD.md) 当检查清单,你或一位队友扮演"烤官",逐条问下去。

## 为什么有用

参考[方法论母本](../reference/以信息为核心的Claude%20code%20AI%20native开发经验_v1.md)第六节(Grill 决策方法论)。核心:**不替你做决策,而是帮你看清决策**——人判断,AI 追问盲区、呈现选项、分析利弊。对零基础成员尤其有用:逼你把模糊念头变明确,且永远给你"我定不了"的出口。

## 产出三件套(即时沉淀)

| 文件 | 存什么 | 何时建 |
|------|--------|--------|
| `CONTEXT.md` | 领域术语表(纯定义) | 第一个术语确定时 |
| `docs/adr/` | 架构决策(背景→决策→替代→后果) | 满足三条件时 |
| `docs/OPEN-DECISIONS.md` | 推迟的决策 + 重访触发 | 推迟时即时 |

## 分发给不克隆仓库的人

```bash
bash scripts/pack-grill-with-docs.sh    # 生成 dist/grill-with-docs.zip
```

把 zip 发给成员,解压后按里面 README 用(Claude 用户装 Claude 版 skill,Codex 用户按需使用 Codex 版 skill 与 AGENTS.md,其他读 method-docs)。
