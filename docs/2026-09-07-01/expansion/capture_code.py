"""Pin upstream revisions and bounded source excerpts; no upstream code execution."""
import datetime
import hashlib
import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPOS = ROOT / 'data/repos'
SLUGS = {'metis': 'Wholiver/metis', 'DeepSeek-Reasonix': 'esengine/DeepSeek-Reasonix',
         'oh-my-openagent': 'code-yeongyu/oh-my-openagent', 'headroom': 'headroomlabs-ai/headroom',
         'opencode': 'anomalyco/opencode', 'aider': 'Aider-AI/aider', 'codex': 'openai/codex'}
SPECS = [
 ('M01','metis','src/core/agent-session.ts',1749,1840),
 ('M02','metis','src/core/agent-session.ts',2040,2145),
 ('M03','metis','src/core/compaction/compaction.ts',322,454),
 ('M04','metis','src/core/performance-runtime.ts',479,590),
 ('M05','metis','src/core/memory-coordinator.ts',439,547),
 ('M06','metis','src/core/agent-session.ts',707,794),
 ('M07','metis','src/core/workflow-runtime.ts',420,479),
 ('R01','DeepSeek-Reasonix','internal/agent/sampling_request.go',103,139),
 ('R02','DeepSeek-Reasonix','internal/agent/sampling_request.go',177,240),
 ('R03','DeepSeek-Reasonix','internal/agent/run_loop.go',208,285),
 ('R04','DeepSeek-Reasonix','internal/agent/progress_guard.go',13,163),
 ('R05','DeepSeek-Reasonix','internal/evidence/progress.go',5,111),
 ('R06','DeepSeek-Reasonix','internal/agent/final_readiness.go',143,220),
 ('R07','DeepSeek-Reasonix','internal/agent/preflight.go',312,322),
 ('R08','DeepSeek-Reasonix','internal/agent/context_manager.go',71,177),
 ('O01','opencode','packages/opencode/src/session/system.ts',26,53),
 ('O02','opencode','packages/opencode/src/provider/transform.ts',303,356),
 ('O03','opencode','packages/opencode/src/session/compaction.ts',271,318),
 ('O04','opencode','packages/opencode/src/provider/transform.ts',359,420),
 ('P01','oh-my-openagent','packages/omo-opencode/src/plugin/hooks/create-continuation-hooks.ts',25,100),
 ('P02','oh-my-openagent','packages/omo-opencode/src/hooks/todo-continuation-enforcer/continuation-injection.ts',49,131),
 ('P03','oh-my-openagent','packages/hashline-core/src/validation.ts',16,90),
 ('P04','oh-my-openagent','packages/hashline-core/src/hash-computation.ts',1,32),
 ('P05','oh-my-openagent','packages/omo-opencode/src/config/schema/oh-my-opencode-config.ts',50,64),
 ('P06','oh-my-openagent','packages/omo-opencode/src/hooks/todo-continuation-enforcer/continuation-injection.ts',165,250),
 ('H01','headroom','headroom/transforms/cache_aligner.py',1,24),
 ('H02','headroom','headroom/transforms/content_router.py',1,28),
 ('H03','headroom','headroom/ccr/tool_injection.py',37,121),
 ('H04','headroom','headroom/ccr/response_handler.py',433,542),
 ('H05','headroom','headroom/cache/compression_store.py',791,830),
 ('H06','headroom','headroom/proxy/server.py',1213,1241),
 ('A01','aider','aider/repomap.py',505,544),
 ('A02','aider','aider/repomap.py',641,704),
 ('A03','aider','aider/coders/base_coder.py',1584,1623),
 ('A04','aider','aider/coders/base_coder.py',925,945),
 ('A05','aider','aider/coders/architect_coder.py',1,47),
 ('C01','codex','codex-rs/core/src/context_manager/history.rs',706,721),
 ('C02','codex','codex-rs/core/src/context_manager/normalize.rs',17,70),
 ('C03','codex','codex-rs/core/src/context_manager/history.rs',637,662),
 ('C04','codex','codex-rs/core/src/tools/parallel.rs',76,139),
 ('C05','codex','codex-rs/core/src/compact.rs',62,106),
 ('C06','codex','codex-rs/core/src/session/turn.rs',422,476),
]


def git(repo, *args):
    return subprocess.check_output(['git', '-C', str(REPOS / repo), *args])


pins = {repo: {'repository': slug, 'revision': git(repo, 'rev-parse', 'HEAD').decode().strip(),
               'commitDate': git(repo, 'log', '-1', '--format=%cI').decode().strip()}
        for repo, slug in SLUGS.items()}
records = []
for key, repo, path, start, end in SPECS:
    raw = git(repo, 'show', f'HEAD:{path}')
    lines = raw.decode('utf-8').splitlines()
    end = min(end, len(lines))
    assert 0 < start <= end <= len(lines), (key, len(lines))
    records.append({'id': key, 'repo': repo, 'path': path, 'start': start, 'end': end,
                    'revision': pins[repo]['revision'], 'fileSha256': hashlib.sha256(raw).hexdigest(),
                    'url': f"https://github.com/{SLUGS[repo]}/blob/{pins[repo]['revision']}/{path}#L{start}-L{end}",
                    'excerpt': '\n'.join(f'{i}: {lines[i-1]}' for i in range(start,end+1))})
payload = {'capturedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'repositories': pins, 'evidence': records}
(ROOT / 'code-evidence.json').write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
md = ['# 固定版本源码证据索引', '', 'Observed-code 表示该版本代码存在并已追踪；不代表部署默认启用或通过真实模型验收。', '', '| ID | 仓库 | 文件与行号 |', '|---|---|---|']
md.extend(f"| {r['id']} | {r['repo']} | [{r['path']}:{r['start']}-{r['end']}]({r['url']}) |" for r in records)
md += ['', '完整源码片段与SHA-256见 [code-evidence.json](code-evidence.json)。上游checkout在data/repos/，未安装依赖或修改代码。', '', '## Revisions', '']
md.extend(f"- {repo}: `{pin['revision']}` ({pin['commitDate']})" for repo,pin in pins.items())
(ROOT / 'code-evidence.md').write_text('\n'.join(md) + '\n', encoding='utf-8')
print(json.dumps({'repositories': pins, 'excerpts': len(records)}, indent=2))
