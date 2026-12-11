cd /opt/render/project/src 2>/dev/null || cd "${APP_DIR:?set APP_DIR}"
BK=".weight-patches/$(date +%Y%m%d-%H%M%S)"; mkdir -p "$BK"

mapfile -t FILES < <(grep -rIl --exclude-dir=node_modules --exclude-dir=.git \
  --exclude-dir=dist --exclude-dir=build --exclude-dir=.next \
  -e INVALID_SITE_WEIGHT . 2>/dev/null || true)
[ "${#FILES[@]}" -gt 0 ] || { echo "No INVALID_SITE_WEIGHT found"; exit 1; }

echo "== files =="; printf '  %s\n' "${FILES[@]}"; echo
read -r -p "Patch to bypass for KAYIT_NO 3372 only? [y/N] " a
[[ "$a" =~ ^[Yy]$ ]] || { echo "Aborted."; exit 0; }

patched=0
for f in "${FILES[@]}"; do
  cp -a "$f" "$BK/$(basename "$f")"

  # block form: if (COND) { ... INVALID_SITE_WEIGHT ... }
  perl -0777 -i -pe '
    s{(if\s*\(\s*)([^{};\n]{1,400}?)(\s*\)\s*\{?[^{}]{0,1500}?INVALID_SITE_WEIGHT)}
     {$1($2) \&\& !((typeof record!=="undefined"\&\&record\&\&record.KAYIT_NO===3372)||(typeof rec!=="undefined"\&\&rec\&\&rec.KAYIT_NO===3372)||(typeof row!=="undefined"\&\&row\&\&row.KAYIT_NO===3372)||(typeof item!=="undefined"\&\&item\&\&item.KAYIT_NO===3372)||(typeof kayit!=="undefined"\&\&kayit\&\&kayit.KAYIT_NO===3372))$3}gxs
  ' "$f"

  # throw form: if (COND) throw new Error("INVALID_SITE_WEIGHT")
  perl -0777 -i -pe '
    s{(if\s*\(\s*)([^;\n]{1,300}?)(\s*\)\s*(?:throw|raise)[^;\n]*?INVALID_SITE_WEIGHT)}
     {$1($2) \&\& !((typeof record!=="undefined"\&\&record\&\&record.KAYIT_NO===3372)||(typeof rec!=="undefined"\&\&rec\&\&rec.KAYIT_NO===3372)||(typeof row!=="undefined"\&\&row\&\&row.KAYIT_NO===3372)||(typeof item!=="undefined"\&\&item\&\&item.KAYIT_NO===3372)||(typeof kayit!=="undefined"\&\&kayit\&\&kayit.KAYIT_NO===3372))$3}gx
  ' "$f"

  if cmp -s "$f" "$BK/$(basename "$f")"; then
    echo "· no change: $f"
  else
    echo "✓ patched:  $f"; patched=$((patched+1))
  fi
done

echo; echo "Patched: $patched file(s)   Backups: $PWD/$BK"
if [ "$patched" -gt 0 ]; then
  git --no-pager diff --stat; echo; git --no-pager diff
  echo; echo "To make it live: Dashboard → your service → Manual Deploy → Restart (no env change needed)."
  echo "To revert:       cp -a \"$BK\"/* .   then restart again."
fi
