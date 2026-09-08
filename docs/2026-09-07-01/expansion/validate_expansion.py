"""Validate research artifacts, pinned excerpts and unchanged Lens source offline."""
import datetime
import hashlib
import json
import re
import subprocess
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parents[2]
errors = []
checks = {}


def require(condition, description):
    if not condition:
        errors.append(description)


def git(*args, cwd=REPO):
    return subprocess.check_output(['git', '-C', str(cwd), *args])


authored = list(ROOT.glob('*.md')) + [ROOT.parent / name for name in (
    'README.md', 'competitor-comparison.md', 'missing-capabilities.md',
    'model-capability-analysis.md')]
link_count = 0
for path in authored:
    source = path.read_text(encoding='utf-8')
    fence = None
    for number, line in enumerate(source.splitlines(), 1):
        require(line == line.rstrip(), f'{path.name}:{number}: trailing whitespace')
        marker = re.match(r'^\s*(`{3,}|~{3,})', line)
        if marker:
            token = marker[1]
            if fence is None:
                fence = token
            elif token[0] == fence[0] and len(token) >= len(fence):
                fence = None
            continue
        if fence:
            continue
        for target in re.findall(r'\]\(([^)]+)\)', line):
            parsed = urlsplit(target.strip('<>'))
            if parsed.scheme or not parsed.path:
                continue
            link_count += 1
            require((path.parent / unquote(parsed.path)).exists(),
                    f'{path.name}:{number}: missing link {target}')
    require(fence is None, f'{path.name}: unclosed fence')
checks['authoredMarkdownFiles'] = len(authored)
checks['localLinkTargetsChecked'] = link_count
checks['anchorValidation'] = 'File targets only; Markdown heading fragments not resolved.'

inventory = json.loads((ROOT.parent / 'research-notes/source-inventory.json').read_text())
for entry in inventory['entries']:
    raw = (REPO / entry['path']).read_bytes()
    require(hashlib.sha256(raw).hexdigest() == entry['sha256'],
            f'Lens source changed: {entry["path"]}')
checks['unchangedLensSourceFiles'] = len(inventory['entries'])

evidence = json.loads((ROOT / 'code-evidence.json').read_text(encoding='utf-8'))
require(len(evidence['evidence']) == 42, 'Expected 42 code excerpts')
require(len({row['id'] for row in evidence['evidence']}) == 42, 'Duplicate evidence IDs')
for row in evidence['evidence']:
    pin = evidence['repositories'][row['repo']]
    require(row['revision'] == pin['revision'], f'{row["id"]}: inconsistent pin')
    raw = git('show', f'{row["revision"]}:{row["path"]}',
              cwd=ROOT / 'data/repos' / row['repo'])
    require(hashlib.sha256(raw).hexdigest() == row['fileSha256'],
            f'{row["id"]}: file hash mismatch')
    lines = raw.decode('utf-8').splitlines()
    require(0 < row['start'] <= row['end'] <= len(lines), f'{row["id"]}: bounds')
    excerpt = '\n'.join(f'{i}: {lines[i-1]}' for i in range(row['start'], row['end'] + 1))
    require(excerpt == row['excerpt'], f'{row["id"]}: excerpt mismatch')
    url = (f'https://github.com/{pin["repository"]}/blob/{row["revision"]}/'
           f'{row["path"]}#L{row["start"]}-L{row["end"]}')
    require(url == row['url'], f'{row["id"]}: permalink mismatch')
checks['pinnedRepositories'] = len(evidence['repositories'])
checks['verifiedCodeExcerpts'] = len(evidence['evidence'])

references = json.loads((ROOT / 'sources/index.json').read_text(encoding='utf-8'))
for row in references:
    require(row.get('status') == 200, f'{row["id"]}: fetch not successful')
    raw = (ROOT / 'data/web' / f'{row["id"]}.html').read_bytes()
    require(hashlib.sha256(raw).hexdigest() == row['sha256'],
            f'{row["id"]}: raw source hash mismatch')
    require((ROOT / 'sources' / f'{row["id"]}.txt').stat().st_size > 0,
            f'{row["id"]}: empty text')
checks['publicHttpSnapshotsVerified'] = len(references)
checks['paperAbstracts'] = sum(row['scope'] == 'abstract' for row in references)
require((ROOT / 'sources/openai-deployment.md').stat().st_size > 0,
        'Missing separately captured OpenAI Docs MCP source')
checks['openaiSource'] = 'Separate MCP text snapshot present; not part of HTTP raw-hash index.'

probes = json.loads((ROOT / 'mechanism-results.json').read_text())
require(probes['modelCalls'] == 0 and len(probes['rows']) == 7, 'Probe count/scope mismatch')
checks['mechanismRows'] = len(probes['rows'])
checks['modelCalls'] = probes['modelCalls']
for path in ROOT.glob('*.py'):
    compile(path.read_text(encoding='utf-8'), str(path), 'exec')
subprocess.run(['node', '--check', str(ROOT / 'mechanism-probes.mjs')], check=True)
checks['scriptSyntax'] = 'Python compile and node --check passed'

changed = set()
for args in [('diff', '--name-only', 'HEAD'), ('ls-files', '--others', '--exclude-standard')]:
    changed.update(git(*args).decode('utf-8').splitlines())
require(all(path.startswith('docs/2026-09-07-01/') for path in changed),
        'Changes outside research directory')
require(not git('diff', 'edb51c4', 'HEAD', '--', 'src', 'package.json', 'pnpm-lock.yaml'),
        'Production baseline diverged from earlier research delivery')
checks['changedPathsWithinResearchDirectory'] = len(changed)
checks['headAtValidation'] = git('rev-parse', 'HEAD').decode().strip()
payload = {'validatedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
           'checks': checks, 'errors': errors, 'passed': not errors}
(ROOT / 'validation-results.json').write_text(
    json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
print(json.dumps(payload, ensure_ascii=True, indent=2))
raise SystemExit(bool(errors))
