#!/usr/bin/env sh
set -eu

DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$DIR/.." && pwd)

# Writes the rendered chat page to page-tests/page.html (git-ignored), then
# runs the shared page behavior tests (harness.js + chat-page.test.js).
(cd "$ROOT" && node -e "process.stdout.write(require('./src/web/chat-page').render('/agent'))" > "$DIR/page.html")
node --test "$DIR/"
