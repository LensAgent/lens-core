# 四仓提交追溯索引

状态：2026-11-01 本地开发快照。此索引记录方案基线相对于各隔离分支 HEAD 可达的新提交；包含代码、测试、CI 与实施记录提交。索引自身及之后的提交不在本快照中，后续进展继续记录在 [实施记录](./implementation-record.md) 和 [执行清单](./task-checklist.md)。

全部为本地提交；本索引不表示已推送、发布或完成整体验收。是否真实运行、迁移、构建和验收，以对应实施记录为准。

## 比较范围

| 仓库 | 方案基线 | 快照 HEAD | 新增提交数 |
| --- | --- | --- | ---: |
| Core | `1af4dd283a95daf940fabffb968c14a50a3dae07` | `06442e03812e1f4b835ce8fffbf1e647b7bd89d3` | 68 |
| Facet | `82863d97c12f301faa863cbb651e49ad03f10837` | `da2f72f1fb873838ff707b9bb479f95082cd93cf` | 30 |
| Executor | `a87283e683e6dd34bc27229b5de67f4fefd22e68` | `21486003126975ba584fcfed6853ac8cbebffc58` | 4 |
| Launcher | `ee0ffe658777e8332136c6541f7565b22a830fcd` | `13c20504e70d701909f7eb2a743e104bf8ee57c4` | 19 |

## 功能关联

- 首次使用、配对及组件交付：Core 初始化及合同门禁、Facet 模型设置、Launcher 审批与恢复；真实组件验证的组合和限制见实施记录。
- 文件回退：Core `634bea8`、Executor `d086cfd`/`20c854e`、Facet `0be8be3`/`aa2a393`/`3cb7d2e`、Launcher `f76a963`/`db0cc8d`/`46c4e5d`。
- Skill 与项目治理：Core `8457e5b`/`8ef4165`/`5d5f103`/`63e7c5b`/`2d294a3`/`1ebaf70`，配套 Facet 与 Launcher 提交见下表；远端发现及项目规则尚未完成。
- MCP：Core `4317d20`/`ee91177`/`69b5915`/`dfc8fb8`/`011481d`，Facet `4e9cbb2`/`1d4be0e`/`a280897`/`ee18fd8`；完整运行与权限验收待集中执行。
- 空闲压缩：Core `6430b1d`/`97f9b66`/`d10cba4`/`52e3055`，Facet `657e19a`；数据库格式 10 及功能验证限制见实施记录。
- Shell 与搜索忽略：Core `1180787`/`875ce47`/`06442e0`，Executor `a3079a6`/`2148600`，Facet `1313fcd`；当前配套 RPC 为 16，平台和行为验收仍待执行。
- 独立侧问：Core `367d46f`、Facet `da2f72f`；数据库格式 11，内存冒烟通过，真实模型、恢复与界面验收待执行。

## 提交清单

各仓按 Git 历史顺序列出完整 SHA 和提交主题。使用 `git show <SHA>` 可查看具体差异；代码提交与对应实施记录分开，便于回溯。

### Core

| 提交 | 主题 |
| --- | --- |
| `4e207d3a8eece9c182e80e99d22066090d4ab977` | docs: refine Lens development plan after review |
| `464ef8f4c8a457280f003cc1405ee3b518f5d495` | feat: initialize Core configuration from the bundled template |
| `22cb023f6555781c85b725a915a91a73f8a6d731` | ci: gate Core candidates on paired component contracts |
| `bafae3ae72619b5a280fccbcdcb2197c8f0f67e5` | fix: bound model context windows to safe integers |
| `c3e1c8887ca4455c6087c9d77fa161d5049d71c0` | docs: record first-use implementation and acceptance |
| `8f2588b69026ada01ee17cc2526e647d3b15606b` | fix: report ignored legacy compaction settings |
| `f943c255fc92ef1406bc60c0a4fdfdb81d42bd8b` | docs: record verified settings changes |
| `3c3ea08ac826e3c39f8c1c6557b8cf3e8cd3f453` | test: verify message execution detail HTTP data |
| `0ae70968e3c72c796163dcb8efad4d35ce1f6a18` | docs: record message execution detail progress |
| `eb9e10e9576d3130e7049f2277e997607df1e1de` | feat: expose context fork boundary state |
| `8c31f101d0295543258d126d50e9d73487fad320` | docs: record context fork delivery |
| `e7091b098f3250f39838a500d8dd4a322b38cc49` | docs: record file revert progress |
| `2cb2181d05fc6f2f90c3fe667ebbe8a26f32bcf6` | docs: record file history path validation |
| `634bea8f8e714d2280a93cbb33b8008b6031f5e8` | feat: expose bounded file history previews |
| `655875a4da5c3086472229c1aa195672a13218f6` | docs: record file preview verification |
| `8457e5b3937d547c6721e478f369f0c91ddc24ae` | feat: persist project skill exclusions |
| `45174cd89cf8501d1ba058306728de95279fa0fd` | docs: record project skill verification |
| `8ef416586d0cbb204d3f48efd476c8ce245cc683` | feat: enforce project subagent depth limits |
| `e76da023d3b99c69e725bec5774b4735203ce7e3` | docs: track pending subagent depth validation |
| `8d1fe16d539d8ae8158403d4a667c5517cdf3d65` | feat: record compiled prompt provenance |
| `afc245f20eafbf5a4111f89756d0f0669580e3cf` | docs: track prompt provenance validation |
| `5d5f103c2229643052f2cce2a53ff9037a462e08` | feat: isolate invalid project skills |
| `5a1565b46f935f6e2e9136f3b7a00808dc995a94` | docs: track skill discovery implementation |
| `63e7c5bce09d4f9b5b35a4c2ffb97eacb96510a6` | feat: configure workspace skill discovery |
| `cfb3a000320dce864a4903e50c8c0085995a3761` | docs: record skill discovery configuration |
| `2d294a34b378f6821431ac6c634f2922a9149807` | feat: report truncated skill file samples |
| `71267e8a23a6e4c82e90daa126b701c46a18cd52` | docs: track skill file sample status |
| `4317d20b61ac69b6285d0846a5436e5c6e2c81e6` | feat: report capability and MCP discovery state |
| `79d31cb396226fc46fbae651641333f60567434b` | docs: track MCP discovery status work |
| `ee9117772f8f09f7ec1c45e7e142a8c74a39ab4d` | feat: support managed MCP stdio servers |
| `69b5915596ea04f77147de2403e44d37bb65bfe0` | feat: configure MCP stdio protocol negotiation |
| `a32438aece5b4c938b922509207aade5c14abd49` | docs: track MCP stdio implementation |
| `dfc8fb8271b3f58e1c5f6ca1c8d2e535a3d86458` | feat: refresh MCP catalogs atomically |
| `6793c057e5d11fc4b113ed7c8d1ed7301ab0ab75` | docs: track MCP catalog refresh work |
| `d9d9f3c93f7ee5e89bdb19f0c61c69d03f1d58d5` | Record launcher npm settings implementation |
| `011481d10116bbdd80089413922b008732551b72` | Await authorization before refreshing MCP tools |
| `236f7343b47fabce9cb934afc2d301f7110c5ee9` | Check runtime import cycles in Core |
| `277c7c6ae1e3467fb5092f57da830a12a751dd80` | Record import checks and MCP authorization fix |
| `7050091a1a6039380ee404375986ba6b3ae5b15c` | Extract Artifact HTTP route registration |
| `122b3fc7c8ad4d215a7c8cc20773578b3f831db3` | Record Artifact route extraction |
| `78f1290f6311d1c9cb32bc4f9f5959f0314f380f` | Extract Result document projection |
| `e2c5d12708deef2cde134dd4d11b5b85d7974ac5` | Record Result projection extraction |
| `61b7593411d8bb32c187071b372957561bd12f30` | Extract Agent request frame construction |
| `0ad5527cc234cc613128f69806f606ba7ecf61c3` | Record Agent request frame extraction |
| `08493e5218b3317cc2ea3a9d289a020e5b4ec6e3` | Prune expired ingress responses without replaying actions |
| `4036494c3e84942a48ee4b2fdba23946168571ec` | Record ingress response retention progress |
| `db793022496029da23904917f9081440b7f40c83` | Prune old model request snapshots with protected baselines |
| `6ceb9ebfa9dff190bf2b762337d48ea92253bc43` | Record model request retention progress |
| `74362d00f3f9933adc87e32669d1c519a956b732` | Record project switch coordination progress |
| `918fc7cd92002b6ad291d294809abd48f7b7fa9c` | Record chat data and stream extraction |
| `e7cd1df2811ca4e3f1cc8c828b22474a5eb1591f` | Add editable user prompt layers |
| `1d99cfd87a39bb0dee48fed7552389cbbdc362c6` | Record prompt editing implementation |
| `1ebaf70ca1a7be764766867031eda3874cc00cdb` | Describe authorized skill resource pagination |
| `ef07ad893f6d256a0f48274ec3dfe9690fea4604` | Record skill and localization progress |
| `ed845f834448b5dc717edc3820cbff264ddf5c97` | Record local background implementation |
| `6430b1d5405f898f6ac449f8274a42632357b7e6` | Coordinate per-agent compaction lifecycle |
| `42817166df25c0c8d9bb9612f286bbcf5f968dad` | Record compaction coordination foundation |
| `97f9b66b05b2ab439af07d52e4aa3ce0b9ade6b6` | Persist idle compaction authorization and claims |
| `d10cba4185106de4059fee7e51043446dbb3afcd` | Schedule explicitly authorized idle compaction |
| `52e3055628735467d878278ae969798e3c58fcb3` | Expose idle compaction controls and durable claims |
| `67c38bd00c659a91c637f6e53787cdb98ad726e8` | Record idle compaction implementation |
| `11807872df075f17e51498c16586c4c134d57794` | Expose authorized workspace shell presets |
| `aad5a156f189f3d86a9b67712abab43940af6bae` | Record shell implementation and validation limits |
| `875ce47c1bfef283e9760c124fcddc88ef1b305e` | Expose gitignore behavior in search capabilities |
| `67ef7eb96489fb60f902b0c978661c55025ed0ad` | Record gitignore search implementation limits |
| `367d46f5bd58d3f3ccf112a3522daeee80c4be5c` | Add isolated tool-free side question runs |
| `a14b3eb5a7953444960ecbed557298be63ba06e8` | Record side question implementation and limits |
| `06442e03812e1f4b835ce8fffbf1e647b7bd89d3` | Align search output schemas with ignore status |

### Facet

| 提交 | 主题 |
| --- | --- |
| `8608671a0bf5efb9fb0d44ce0e5f993e180cb34c` | test: verify model compaction contract over HTTP |
| `8f60c4e20d1c596da8629f0a5b6676295179fe1c` | ci: gate Facet checks and releases on paired Core contracts |
| `01bc900aed1d12d83b3ec7b2c32cbf1bb039e6c9` | fix: validate model settings and preserve config source fields |
| `b0188d173ccd90e70dbab6034c37baf3e16065ed` | fix: show actual capability and configuration settings |
| `12027a77ef426fc0e746a562e4821dbd242485a3` | feat: explain message execution and recovery |
| `215f65385abfdad1f7e69262812750e26826248c` | feat: fork context from chat turns |
| `0be8be302c896de0d3ab49d38216ab944c1c8260` | feat: preview and revert recorded file changes |
| `aa2a393423e04f992adce1b8d0b083cf4bc07275` | test: cover redirected file history conflicts |
| `3cb7d2eee90aaa4861c61819e4c8197f16770394` | feat: show file history differences |
| `38ad0413d7cc5f7508903f5cb85e98c1c40282ab` | feat: manage project skills |
| `9898df6bee774bb208b07e4bbf894fcc07f99c0a` | feat: configure project subagent depth |
| `d58f37dfc3ade06d20d113cad25fb2822a294674` | feat: show prompt sources for each attempt |
| `1bbac870dad19c26cc031db5319dbb1bf477ecb6` | feat: show project skill discovery issues |
| `3d2109dc7ef7160b49db3978152c0c314fd17526` | feat: identify outdated skill snapshots |
| `4e9cbb22f7da64628df5baa170a1ab639ba67085` | fix: align agent capability controls with core |
| `1d4be0ea5e5a96ea123060b84ec61e9140d9703d` | feat: configure MCP local processes |
| `a280897079602f083be274204f726e6345b089ca` | feat: expose MCP stdio protocol selection |
| `ee18fd881e3c454c8f7bd0b0db299aef7152f026` | feat: refresh MCP server discovery |
| `38ca6b1fd3aa88aa08c87d201f796275b0fa0795` | Check runtime import cycles in Facet |
| `89cc291be065dd1e14c3be3e54c5aa1fb769cce1` | Show ingress response retention status |
| `89da0212de554cb217af257c702526f1eac2b911` | Show pruned model request snapshots |
| `31e934c71a04e1f00b7cbf74b5bbad585422e074` | Coordinate project switches in a dedicated hook |
| `841c257783dda12e3b25213a254267c48d3a107c` | Extract chat data queries |
| `d205e9cc1229d924454a204f1626028d3af4f353` | Extract chat stream handoff |
| `c73ae223fa8ff50b5c920cf0ee6878f4dc39d691` | Expose user and initial prompt editing |
| `f72bdba097602ee1495b22fcfe4a6a7c87437f0d` | Localize navigation and task composer |
| `95038169c2925831a8d2443a49a6b17f7b10f5b0` | Add local static background images |
| `657e19a0987cae50463a8636093c5b9aefd0e3f3` | Add idle compaction settings and status |
| `1313fcd9ab3e0d15cbd10fff4c970ea893ee3b93` | Add explicit shell script direct calls |
| `da2f72f1fb873838ff707b9bb479f95082cd93cf` | Add side questions to conversation composer |

### Executor

| 提交 | 主题 |
| --- | --- |
| `d086cfdd47f1e491d191b785908df9c2a017e517` | fix: validate history paths before reading |
| `20c854eb7ea7aab07cf7ceac00a587e294b276a3` | feat: preview bounded file history content |
| `a3079a6e8351b1ab69d3979bb3accc68ef41fdaa` | Add workspace shell discovery and execution |
| `21486003126975ba584fcfed6853ac8cbebffc58` | Honor authorized workspace gitignore rules in search |

### Launcher

| 提交 | 主题 |
| --- | --- |
| `7bf8416d2272f9081ccc588481538700e7af34c3` | fix: reject incomplete component templates before activation |
| `d922a51451f4b266a56047ad9b0b5deb6084c1f6` | fix: own persistent pairing worker outside management polling |
| `9847461c31911c695e4df2cbac788e2a16ef892b` | feat: manage local pairing devices with revision-safe actions |
| `f6d6aabc4addaa7a8811789c5cc4612beec7e98a` | fix: report configuration results after component installation |
| `92c9047a5de73b45502d2be3e1318469fd6100c8` | fix: align npm diagnostics with component installation context |
| `db06fae7ecd8b56745ced5532fcc3b2a7fe7f7e8` | test: verify packed first use and local pairing recovery |
| `b9e6e64d9a604d095956ddb5f36114b2661d47cc` | feat: manage local pairing devices through native launcher |
| `733178aa65254ccf78616f20250a9c450bdc3bea` | test: verify packed Executor lifecycle and authorization recovery |
| `1744c6bcb43210def3fde1ba3384f9056980bbaa` | test: verify baseline upgrades and project HTTP isolation |
| `9d7982ba722ae1a98af9184ba5c76e111b12f287` | test: generate disposable npm redaction sample |
| `9664a6aeab51c08fc9e0bfe3a623ac504f19df07` | test: verify extracted native distribution before upload |
| `e29f11e917230b945a558e05738816bad20dd7f3` | test: verify revocation convergence under network partition |
| `c551031b0d71b1ae333d31993bd66954c1e2f3ec` | fix: identify single-instance contention on Windows |
| `f76a963915349251ff4e874bc515fd8260cd188a` | test: exercise file revert with real components |
| `db0cc8d6aa4f1a567456c66ce1c7c3724fc0b46c` | test: reject redirected file history paths |
| `46c4e5d303d9400331378f1ebd6a91823f1bd45d` | test: verify packed file history previews |
| `5d5fb7d504782662195718442c3aaefdd11d49d7` | test: verify project skill persistence and upgrade |
| `3dc379d300e024684552f349e292f110eefd8e42` | Show npm registry configuration in launcher settings |
| `13c20504e70d701909f7eb2a743e104bf8ee57c4` | Check runtime import cycles in Launcher |

