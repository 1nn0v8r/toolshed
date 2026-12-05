#!/usr/bin/env bash
# Build a self-contained Debian/Ubuntu .deb package for toolshed.
# Usage: bash packaging/build-linux-deb.sh <version> <stage-dir> <out-file>
set -euo pipefail

VERSION="${1:?version required}"
STAGE_DIR="${2:?stage-dir required}"
OUT_FILE="${3:?out-file required}"

STAGE_ABS="$(cd "$STAGE_DIR" && pwd)"
mkdir -p "$(dirname "$OUT_FILE")"
OUT_ABS="$(cd "$(dirname "$OUT_FILE")" && pwd)/$(basename "$OUT_FILE")"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

PKG_DIR="$WORK_DIR/toolshed_${VERSION}_amd64"
mkdir -p "$PKG_DIR/DEBIAN" "$PKG_DIR/opt/toolshed" "$PKG_DIR/usr/share/applications"

cp -R "$STAGE_ABS/." "$PKG_DIR/opt/toolshed/"
chmod 755 "$PKG_DIR/opt/toolshed/bin/toolshed"
chmod 755 "$PKG_DIR/opt/toolshed/runtime/bin/node"

cat > "$PKG_DIR/usr/share/applications/toolshed.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Toolshed UI
Comment=Unified MCP & CLI toolkit for AI coding assistants
Exec=/usr/local/bin/toolshed ui
Terminal=true
Categories=Development;Utility;
EOF

INSTALLED_KB="$(du -sk "$PKG_DIR/opt/toolshed" | awk '{print $1}')"

cat > "$PKG_DIR/DEBIAN/control" <<EOF
Package: toolshed
Version: ${VERSION}
Section: devel
Priority: optional
Architecture: amd64
Installed-Size: ${INSTALLED_KB}
Maintainer: Toolshed Maintainers <https://github.com/1nn0v8r/toolshed>
Description: Unified CLI, local Web UI, and dev-context MCP server for AI coding assistants
 Self-contained toolshed installation with bundled Node.js runtime, local Web UI
 installer, unified dev-context-mcp server, and standalone CLI utilities.
EOF

cat > "$PKG_DIR/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
mkdir -p /usr/local/bin
ln -sf /opt/toolshed/bin/toolshed /usr/local/bin/toolshed
EOF
chmod 755 "$PKG_DIR/DEBIAN/postinst"

cat > "$PKG_DIR/DEBIAN/prerm" <<'EOF'
#!/bin/sh
set -e
if [ -L /usr/local/bin/toolshed ]; then
  rm -f /usr/local/bin/toolshed
fi
EOF
chmod 755 "$PKG_DIR/DEBIAN/prerm"

dpkg-deb --build --root-owner-group "$PKG_DIR" "$OUT_ABS"
echo "Built Debian package: $OUT_ABS"
