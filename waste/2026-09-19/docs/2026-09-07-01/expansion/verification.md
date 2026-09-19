# 扩展研究验证与复现

本轮仅增加研究文档、公开参考文本、证据与实验脚本，不修改生产源码、依赖或旧版架构图。原始分享页面及上游完整仓库在 `data/`，已被研究目录既有规则忽略，不提交。

## 验证对象

[验证脚本](validate_expansion.py) 检查本轮 Markdown 本地文件链接、代码围栏及尾空白；验证原有 48 个 Lens 源码 hash、7 个上游固定 revision 的 42 段源码/hash/行号/permalink，以及 17 份 HTTP 来源原始快照 hash。OpenAI 官方文档由 Docs MCP 单独获取，保存为文本，不冒充 HTTP hash 校验结果。链接检查不解析 heading fragment，也不逐一请求远端 permalink。

[mechanism-probes.mjs](mechanism-probes.mjs) 使用真实 Lens ContextEngine、normalizeOutput、ArtifactStore 与 SQLite fixture，加上上游 hashline 纯函数及研究原型。共 7 条记录，真实模型调用数为 0。它不启动上游完整应用，不安装上游依赖，也不证明 LLM 会遵循注入状态或主动检索。具体数值与局限见 [扩展入口](README.md)。

## 复现

在仓库根目录、已有项目依赖的 Node 24 环境执行：

```powershell
node --import tsx docs/2026-09-07-01/expansion/mechanism-probes.mjs
python docs/2026-09-07-01/expansion/validate_expansion.py
pnpm run lint
pnpm run secret-scan
git diff --check
```

新 checkout 需要先准备忽略的 `expansion/data/repos/`：按 [code-evidence.json](code-evidence.json) 的 repositories 对照表，从各 GitHub 仓库克隆到对应目录，并 checkout **完整 revision**。无需安装它们的依赖。源码验证与 hashline probe 依赖这些固定版本；缺失时应失败，不用其他版本静默替代。

公开资料重采集可运行 `python docs/2026-09-07-01/expansion/collect_references.py`，也可在其后传一个或多个来源 ID。当前网络内容可能变化，重采集会改写来源时间/hash/文本，不能当作重现原始历史页面。`capture_code.py` 从本地上游 HEAD 重新生成证据，须先核对 revision。分享页提取脚本要求先保存公开页面到 `data/share.html`；完整分享内容不随报告发布。

## 实验诊断与边界

- HTML/Markdown 资料提取最初误把 Markdown 示例中的 `<title>` 当网页标题；已区分真实 HTML 与 Markdown，重新采集成功。
- Artifact 初始比较使用 JSON 字符串相等，会被 canonical key 排序影响；已改为深层语义相等，并另外检查保存字节 hash。报告不声称保留原始 JSON 字面顺序。
- hashline 普通过期拒绝和碰撞均来自执行上游纯函数；不是完整 edit pipeline 的安全审计。
- tool discovery 使用 oracle 选择；cache 使用合成公共前缀；verification freshness 是策略例。这三项都不是已接入 Lens 的产品功能。
- 未运行真实模型质量 A/B、上游全量测试、跨竞品 CPU/内存/延迟基准、真实 hosted PTC 或多模态服务验收。原报告性能结果未因文档扩展而重新测量。
- 独立研究指引原外部路径当前不存在；已读取仓库保存的全文副本，沿用其证据与输出要求。

本轮检查的机器记录见 [validation-results.json](validation-results.json)。

## 实际检查结果（2026-09-08）

| 检查 | 结果 / 范围 |
|---|---|
| `node --import tsx .../mechanism-probes.mjs` | exit 0，7 条记录，模型调用 0；结果与正文数值一致 |
| `python .../validate_expansion.py` | exit 0；48 个 Lens 源码 hash、42 段上游源码、17 份 HTTP 原始快照匹配；Python/JS 语法通过 |
| `pnpm run lint` | exit 0；研究脚本采用隔离配置，上游忽略目录不属于生产 lint 范围 |
| `pnpm run secret-scan` | exit 0；在新增研究文件暂存后执行，覆盖这些文件及原跟踪文件 |
| `git diff --cached --check` | exit 0；未发现暂存补丁空白错误 |
| 变更范围 | 仅 `docs/2026-09-07-01/`；不含忽略的完整上游 checkout 或分享聊天 |

文档和研究脚本改动未扩大到生产代码，因此未重复原轮已完成的 typecheck/build 或性能测试。实际使用 Node v24.16.0、pnpm v11.16.0；项目依赖版本按 package.json 与 pnpm-lock.yaml 核对，未升级。
