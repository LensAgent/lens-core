"""Collect public first-party research sources. No model calls or credentials."""
import concurrent.futures
import datetime
import hashlib
import json
import re
import sys
import urllib.request
from html import unescape
from pathlib import Path

sys.stdout.reconfigure(encoding='utf-8')
ROOT = Path(__file__).resolve().parent
OUT = ROOT / 'sources'
OUT.mkdir(exist_ok=True)
(ROOT / 'data/web').mkdir(parents=True, exist_ok=True)
SOURCES = {
    'react': 'https://arxiv.org/abs/2210.03629',
    'reflexion': 'https://arxiv.org/abs/2303.11366',
    'self-refine': 'https://arxiv.org/abs/2303.17651',
    'self-correction-limits': 'https://arxiv.org/abs/2310.01798',
    'llmcompiler': 'https://arxiv.org/abs/2312.04511',
    'swe-agent': 'https://arxiv.org/abs/2405.15793',
    'lost-in-middle': 'https://arxiv.org/abs/2307.03172',
    'test-time-compute': 'https://arxiv.org/abs/2408.03314',
    'gepa': 'https://arxiv.org/abs/2507.19457',
    'ace': 'https://arxiv.org/abs/2510.04618',
    'rlm': 'https://arxiv.org/abs/2512.24601',
    'deepseek-thinking': 'https://api-docs.deepseek.com/guides/thinking_mode',
    'deepseek-cache': 'https://api-docs.deepseek.com/guides/kv_cache',
    'anthropic-tools': 'https://www.anthropic.com/engineering/advanced-tool-use',
    'anthropic-context': 'https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents',
    'claude-skills': 'https://code.claude.com/docs/en/skills.md',
    'claude-memory': 'https://code.claude.com/docs/en/memory.md',
}


def collect(pair):
    key, url = pair
    try:
        request = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(request, timeout=25) as response:
            raw = response.read()
            final_url, status = response.url, response.status
        html = raw.decode('utf-8', errors='replace')
        (ROOT / 'data/web' / f'{key}.html').write_bytes(raw)
        if not re.match(r'\s*(?:<!doctype html|<html\b)', html, re.I):
            text = '\n'.join(line.rstrip() for line in html.splitlines()) + '\n'
            title = next((line.lstrip('# ') for line in text.splitlines() if line.startswith('# ')), key)
            (OUT / f'{key}.txt').write_text(text, encoding='utf-8')
            return {'id': key, 'url': url, 'finalUrl': final_url, 'status': status, 'title': title,
                    'scope': 'markdown-page', 'sha256': hashlib.sha256(raw).hexdigest(),
                    'characters': len(text), 'retrievedAt': datetime.datetime.now(datetime.timezone.utc).isoformat()}
        title_match = re.search(r'<title[^>]*>(.*?)</title>', html, re.S)
        abstract = re.search(r'<blockquote[^>]*class="abstract[^>]*>(.*?)</blockquote>', html, re.S)
        selected = abstract.group(1) if abstract else html
        selected = re.sub(r'<(script|style)\b[^>]*>.*?</\1>', '', selected, flags=re.S)
        selected = re.sub(r'</(?:p|h[1-6]|li|tr|div|section)>', '\n', selected)
        selected = unescape(re.sub(r'<[^>]+>', ' ', selected))
        selected = re.sub(r'[ \t]+', ' ', selected)
        text = '\n'.join(line.strip() for line in selected.splitlines() if line.strip()) + '\n'
        title = unescape(title_match.group(1)) if title_match else text.splitlines()[0]
        (OUT / f'{key}.txt').write_text(text, encoding='utf-8')
        return {'id': key, 'url': url, 'finalUrl': final_url, 'status': status, 'title': title,
                'scope': 'abstract' if abstract else 'page-text', 'sha256': hashlib.sha256(raw).hexdigest(),
                'characters': len(text), 'retrievedAt': datetime.datetime.now(datetime.timezone.utc).isoformat()}
    except Exception as error:
        return {'id': key, 'url': url, 'error': str(error)}


selected = {k: v for k, v in SOURCES.items() if not sys.argv[1:] or k in sys.argv[1:]}
with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
    rows = list(pool.map(collect, selected.items()))
if sys.argv[1:] and (OUT / 'index.json').exists():
    rows = [row for row in json.loads((OUT / 'index.json').read_text(encoding='utf-8')) if row['id'] not in selected] + rows
(OUT / 'index.json').write_text(json.dumps(rows, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
for row in rows:
    print(row['id'], row.get('status'), row.get('title', row.get('error')))
