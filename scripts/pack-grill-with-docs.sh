#!/usr/bin/env bash
# 打包 grill-with-docs 为可分发归档(Claude skill + Codex skill + 工具无关方法论)。
#   用法: bash scripts/pack-grill-with-docs.sh
#   产物: dist/grill-with-docs.zip
# 分发对象:不克隆本仓库的成员。Claude 用户装 claude-skill/,Codex 用户按需使用 codex-skill/,其他 AI / 人读 method-docs/。
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

SRC_CLAUDE_SKILL=.claude/skills/grill-with-docs
SRC_CODEX_SKILL=.agents/skills/grill-with-docs
SRC_DOCS=docs/grill-with-docs
DIST=dist/grill-with-docs

[ -d "$SRC_CLAUDE_SKILL" ] || { echo "✗ 找不到 $SRC_CLAUDE_SKILL"; exit 1; }
[ -d "$SRC_CODEX_SKILL" ] || { echo "✗ 找不到 $SRC_CODEX_SKILL"; exit 1; }
[ -d "$SRC_DOCS"  ] || { echo "✗ 找不到 $SRC_DOCS"; exit 1; }

rm -rf dist
mkdir -p "$DIST"

cp -r "$SRC_CLAUDE_SKILL" "$DIST/claude-skill" # Claude 用户:复制到 ~/.claude/skills/grill-with-docs/
cp -r "$SRC_CODEX_SKILL" "$DIST/codex-skill"   # Codex 用户:复制到 .agents/skills/grill-with-docs/
cp AGENTS.md "$DIST/AGENTS.md"            # Codex 用户:并入 ~/.codex/AGENTS.md 或项目根
cp -r "$SRC_DOCS"  "$DIST/method-docs"    # 任何 AI / 人:读或贴进上下文
cp "$SRC_DOCS/README.md" "$DIST/README.md"  # 顶层入口(按工具路由)

( cd dist && zip -rqX grill-with-docs.zip grill-with-docs -x "*.DS_Store" )
rm -rf "$DIST"   # 清理 staging,只留 zip 入库

echo "✓ 已生成: dist/grill-with-docs.zip"
ls -lh dist/grill-with-docs.zip
echo "  Claude 用户:claude-skill/ → ~/.claude/skills/grill-with-docs/"
echo "  Codex 用户:codex-skill/ → .agents/skills/grill-with-docs/;AGENTS.md 放项目根或 ~/.codex/AGENTS.md"
echo "  其他 AI / 人:读 method-docs/README.md 与 METHOD.md"
