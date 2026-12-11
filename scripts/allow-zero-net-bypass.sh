#!/usr/bin/env bash
# One-shot bypass for INVALID_SITE_WEIGHT so a single stuck capture
# (TARTIM1 == TARTIM2 → NET = 0) can be replayed without globally relaxing
# zero-net validation.
#
# Run on Render Shell:
#   cd /opt/render/project/src
#   bash scripts/allow-zero-net-bypass.sh
#
# After the script commits + pushes:
#   1. Dashboard → Environment → ALLOW_ZERO_NET_BYPASS=1 → Save
#   2. Replay only capture hmZ2ZHGeJiZipqNaUUdC (KAYIT_NO 3372)
#   3. Dashboard → Environment → ALLOW_ZERO_NET_BYPASS=0 (or delete) → Save

set -euo pipefail
APP_DIR="${APP_DIR:-/opt/render/project/src}"
cd "$APP_DIR"

BK=".weight-patches/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BK"

mapfile -t FILES < <(grep -rIl --exclude-dir=node_modules --exclude-dir=.git \
    --exclude-dir=dist --exclude-dir=build --exclude-dir=.next \
    -e INVALID_SITE_WEIGHT . 2>/dev/null || true)
[ "${#FILES[@]}" -gt 0 ] || { echo "No INVALID_SITE_WEIGHT found under $APP_DIR"; exit 1; }

echo "== current guards =="
for f in "${FILES[@]}"; do echo "--- $f ---"; grep -n -B8 -A4 INVALID_SITE_WEIGHT "$f" || true; echo; done

read -r -p "Patch these files? [y/N] " a
[[ "$a" =~ ^[Yy]$ ]] || { echo "Aborted."; exit 0; }

patched=0
for f in "${FILES[@]}"; do
  cp -a "$f" "$BK/$(basename "$f")"

  perl -0777 -i -pe '
    s{(if\s*\(\s*)([^{};\n]{1,400}?)(\s*\)\s*\{?[^{}]{0,1200}?INVALID_SITE_WEIGHT)}
     {$1($2) \&\& process.env.ALLOW_ZERO_NET_BYPASS !== "1"$3}gxs
  ' "$f"

  perl -0777 -i -pe '
    s{(if\s*\(\s*)([^;\n]{1,300}?)(\s*\)\s*(?:throw|raise)[^;\n]*?INVALID_SITE_WEIGHT)}
     {$1($2) \&\& process.env.ALLOW_ZERO_NET_BYPASS !== "1"$3}gx
  ' "$f"

  if cmp -s "$f" "$BK/$(basename "$f")"; then
    echo "· no change: $f"
  else
    echo "✓ patched:  $f"; patched=$((patched+1))
  fi
done

echo; echo "Patched files: $patched   Backups: $BK"
[ "$patched" -gt 0 ] || { echo "Nothing changed — inspect the guards above."; exit 1; }

echo "== diff =="; git --no-pager diff --stat; git --no-pager diff

read -r -p "Commit and push this patch? [y/N] " c
[[ "$c" =~ ^[Yy]$ ]] || { echo "Left uncommitted. Backups in $BK"; exit 0; }

git add -A
git commit -m "bypass INVALID_SITE_WEIGHT for one-off replay via ALLOW_ZERO_NET_BYPASS"
git push

cat <<'EOF'

✓ Pushed. Next:

  Dashboard → Environment → ALLOW_ZERO_NET_BYPASS=1 → Save → wait for deploy
  Replay ONLY capture hmZ2ZHGeJiZipqNaUUdC (KAYIT_NO 3372)
  Dashboard → Environment → ALLOW_ZERO_NET_BYPASS=0 (or delete) → Save

Revert the code patch itself:
  cp -a .weight-patches/*/* .
  git add -A && git commit -m "revert zero-net bypass" && git push
EOF
