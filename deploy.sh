#!/usr/bin/env bash
# 歌コーチを GitHub Pages に公開/更新する。
#   使い方: ./deploy.sh
# ビルドして dist/ の中身を gh-pages ブランチへ force-push する。
# 公開URL: https://masaru-ai.github.io/uta-coach/
set -euo pipefail

cd "$(dirname "$0")"
REPO_URL="https://github.com/masaru-ai/uta-coach.git"

echo "▶ ビルド中…"
npm run build

echo "▶ gh-pages に公開中…"
TMP="$(mktemp -d)"
cp -R dist/. "$TMP/"
touch "$TMP/.nojekyll"
cd "$TMP"
git init -q
git checkout -q -b gh-pages
git add -A
git -c user.email="kourintaiya@nifty.com" -c user.name="Masaru Yoshida" commit -q -m "deploy: 歌コーチ"
git push -f "$REPO_URL" gh-pages
cd - >/dev/null
rm -rf "$TMP"

echo "✅ 完了: https://masaru-ai.github.io/uta-coach/ （反映まで数十秒）"
