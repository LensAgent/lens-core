"""Extract public, server-rendered message text; never execute embedded scripts."""
import hashlib
import json
import sys
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.stdout.reconfigure(encoding='utf-8')


class Messages(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []
        self.current = None
        self.messages = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag in ('script', 'style'):
            self.skip += 1
        if attrs.get('data-message-author-role') in ('user', 'assistant'):
            self.current = {'role': attrs['data-message-author-role'], 'text': []}
            self.messages.append(self.current)
            self.stack.append(tag)
        elif self.current is not None and tag not in ('br', 'hr', 'img', 'input', 'meta', 'link', 'wbr', 'source'):
            self.stack.append(tag)
        if self.current is not None and tag in ('p', 'li', 'h1', 'h2', 'h3', 'h4', 'tr', 'br', 'pre'):
            self.current['text'].append('\n')

    def handle_endtag(self, tag):
        if tag in ('script', 'style'):
            self.skip = max(0, self.skip - 1)
        if self.current is not None and self.stack:
            if tag in self.stack:
                while self.stack:
                    if self.stack.pop() == tag:
                        break
            if not self.stack:
                self.current = None

    def handle_data(self, data):
        if self.current is not None and not self.skip:
            self.current['text'].append(data)


source = (ROOT / 'data/share.html').read_bytes()
parser = Messages()
parser.feed(source.decode('utf-8'))
messages = [{'role': m['role'], 'text': ''.join(m['text']).strip()} for m in parser.messages]
if not messages:
    html = source.decode('utf-8')
    marker = 'window.__reactRouterContext.streamController.enqueue('
    start = html.index(marker) + len(marker)
    encoded, _ = json.JSONDecoder().raw_decode(html[start:])
    table = json.loads(encoded)
    memo = {}

    def decode(index):
        if index < 0:
            return None
        if index in memo:
            return memo[index]
        value = table[index]
        if isinstance(value, dict):
            result = {}
            memo[index] = result
            for key, ref in value.items():
                result[table[int(key[1:])]] = decode(ref)
            return result
        if isinstance(value, list):
            result = []
            memo[index] = result
            result.extend(decode(ref) if isinstance(ref, int) else ref for ref in value)
            return result
        return value

    for entry in table:
        if not isinstance(entry, dict):
            continue
        for key, ref in entry.items():
            if key.startswith('_') and table[int(key[1:])] == 'linear_conversation':
                conversation = decode(ref)
                for node in conversation:
                    message = node.get('message') or {}
                    role = (message.get('author') or {}).get('role')
                    if role not in ('user', 'assistant') or message.get('channel') == 'analysis':
                        continue
                    parts = (message.get('content') or {}).get('parts') or []
                    text = '\n'.join(p for p in parts if isinstance(p, str))
                    if text:
                        messages.append({'role': role, 'channel': message.get('channel'), 'text': text})
(ROOT / 'data/share-messages.json').write_text(json.dumps(messages, ensure_ascii=False, indent=2), encoding='utf-8')
(ROOT / 'data/share-messages.txt').write_text('\n\n'.join(f"MESSAGE {i}: {m['role']}\n{m['text']}" for i, m in enumerate(messages)), encoding='utf-8')
print(json.dumps({'messages': len(messages), 'characters': sum(len(m['text']) for m in messages), 'rawSha256': hashlib.sha256(source).hexdigest()}, indent=2))
