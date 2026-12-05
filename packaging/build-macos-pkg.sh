#!/usr/bin/env bash
# Build a self-contained macOS .pkg installer for toolshed.
# Usage: bash packaging/build-macos-pkg.sh <version> <stage-dir> <out-file>
set -euo pipefail

VERSION="${1:?version required}"
STAGE_DIR="${2:?stage-dir required}"
OUT_FILE="${3:?out-file required}"

STAGE_ABS="$(cd "$STAGE_DIR" && pwd)"
OUT_DIR="$(cd "$(dirname "$OUT_FILE")" 2>/dev/null && pwd || (mkdir -p "$(dirname "$OUT_FILE")" && cd "$(dirname "$OUT_FILE")" && pwd))"
OUT_ABS="$OUT_DIR/$(basename "$OUT_FILE")"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

PKG_ROOT="$WORK_DIR/root"
SCRIPTS_DIR="$WORK_DIR/scripts"
mkdir -p "$PKG_ROOT/usr/local/lib/toolshed" "$SCRIPTS_DIR"

cp -R "$STAGE_ABS/." "$PKG_ROOT/usr/local/lib/toolshed/"
chmod 755 "$PKG_ROOT/usr/local/lib/toolshed/bin/toolshed"
chmod 755 "$PKG_ROOT/usr/local/lib/toolshed/runtime/bin/node"

cat > "$SCRIPTS_DIR/postinstall" <<'EOF'
#!/bin/sh
set -e
mkdir -p /usr/local/bin
ln -sf /usr/local/lib/toolshed/bin/toolshed /usr/local/bin/toolshed
exit 0
EOF
chmod 755 "$SCRIPTS_DIR/postinstall"

COMP_PKG="$WORK_DIR/toolshed-component.pkg"
pkgbuild \
  --root "$PKG_ROOT" \
  --scripts "$SCRIPTS_DIR" \
  --identifier "io.github.1nn0v8r.toolshed" \
  --version "$VERSION" \
  --install-location "/" \
  "$COMP_PKG"

productbuild \
  --package "$COMP_PKG" \
  "$OUT_ABS"

echo "Built macOS pkg: $OUT_ABS"
