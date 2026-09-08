# 调用链与反例笔记

主链见[runtime-flow](../runtime-flow.md)。本笔记保留容易被文档或名称误导的判断。

1. Kernel只依赖Model Port是设计意图；当前AgentRuntime参数类型是具体AiModelGateway，Store也无独立只读领域Port。
2. Prompt cache planner实际运行，默认disabled仍有CPU成本；但wire hints未使用。不能同时说它“完全没运行”和“产生缓存收益”。
3. Executive在attempt preparation写digest与count，没有verified→completion分支。配置verification不等于任务检查执行。
4. tool result原始Result有错误，Yield的模型可见内容却没有；必须追到下一次Gateway请求，不能停在completeCall。
5. Agent模型事件循环忽略end reason，但streamText的error会抛出；不能说所有模型错误都被记成功。
6. ToolStart后禁止retry保护了已开始输出语义，是正确设计；缺backoff不是要求允许partial-response replay。
7. Scheduler的Call并发是真实的；它不控制Provider模型并发，MCP同server claim会串行。单项实现正确不意味着全系统资源受控。
8. Recovery补ledger并不意味着cancel也补ledger。测试已将这两个路径分开。
9. PTC具备hosted SDK bridge，不能把缺本地JS runtime当PTC完全缺失。本次未验证真实Provider端。
10. full fork复制COMPLETE group，因此新任务首个OPEN group可能完全被排除；需要明确初始目标，而非笼统“支持full context”。
11. 普通Artifact HTTP读取可行；模型并无等价tool，不能用UI下载测试替代模型可见性。
12. 初步怀疑slash wrapper可绕Policy；实际参数在外层被unwrap丢command，复现排除此具体绕过假设。
13. generic prompt短，没有默认过长的证据。用户显式加载很多Skill可能放大token，但没有把这种假设算成实测问题。
14. EventLog默认关闭；其平方快照成本必须标注enabled条件。ConfigStrategy显式只允许default，不是可选策略失效。
15. Snapshot与pagination读取还有全量/全局revision成本，但本次未做海量Task或跨Project游标重试benchmark，不提供虚构吞吐。

文档偏差只记录，不修生产文档：CONTEXT/Architecture中的完整group-preserving projection、reasoning-state roundtrip、完整Preserved Segment复制、Subagent Barrier和更细Provider cache语义，不能替代当前上述代码行为。现有文档已经多处注明设计参考，因此本报告不把每个未实现术语都升级为bug。
