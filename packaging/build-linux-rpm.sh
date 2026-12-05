#!/usr/bin/env bash
# Build a self-contained Fedora/RHEL/openSUSE .rpm package for toolshed.
# Usage: bash packaging/build-linux-rpm.sh <version> <stage-dir> <out-file>
set -euo pipefail

VERSION="${1:?version required}"
STAGE_DIR="${2:?stage-dir required}"
OUT_FILE="${3:?out-file required}"

STAGE_ABS="$(cd "$STAGE_DIR" && pwd)"
mkdir -p "$(dirname "$OUT_FILE")"
OUT_ABS="$(cd "$(dirname "$OUT_FILE")" && pwd)/$(basename "$OUT_FILE")"

# RPM Version cannot contain hyphens
RPM_VERSION="${VERSION//-/.}"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

TOPDIR="$WORK_DIR/rpmbuild"
mkdir -p "$TOPDIR/BUILD" "$TOPDIR/RPMS" "$TOPDIR/SOURCES" "$TOPDIR/SPECS" "$TOPDIR/SRPMS"

cat > "$TOPDIR/SPECS/toolshed.spec" <<EOF
%global debug_package %{nil}
%define _build_id_links none
%define __brp_strip %{nil}
%define __brp_strip_comment_note %{nil}
%define __brp_strip_static_archive %{nil}
%define __os_install_post %{nil}

Name:           toolshed
Version:        ${RPM_VERSION}
Release:        1
Summary:        Unified CLI, local Web UI, and dev-context MCP server for AI coding assistants
License:        AGPL-3.0-only
URL:            https://github.com/1nn0v8r/toolshed
BuildArch:      x86_64
AutoReqProv:    no

%description
Self-contained toolshed installation with bundled Node.js runtime, local Web UI
installer, unified dev-context-mcp server, and standalone CLI utilities.

%install
mkdir -p %{buildroot}/opt/toolshed %{buildroot}/usr/share/applications
cp -a "${STAGE_ABS}/." %{buildroot}/opt/toolshed/
chmod 755 %{buildroot}/opt/toolshed/bin/toolshed
chmod 755 %{buildroot}/opt/toolshed/runtime/bin/node
cat > %{buildroot}/usr/share/applications/toolshed.desktop <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Toolshed UI
Comment=Unified MCP & CLI toolkit for AI coding assistants
Exec=/usr/local/bin/toolshed ui
Terminal=true
Categories=Development;Utility;
DESKTOP

%post
mkdir -p /usr/local/bin
ln -sf /opt/toolshed/bin/toolshed /usr/local/bin/toolshed

%preun
if [ "\$1" -eq 0 ] && [ -L /usr/local/bin/toolshed ]; then
  rm -f /usr/local/bin/toolshed
fi

%files
/opt/toolshed
/usr/share/applications/toolshed.desktop
EOF

rpmbuild --define "_topdir $TOPDIR" --target x86_64 -bb "$TOPDIR/SPECS/toolshed.spec"
RPM_BUILT="$(find "$TOPDIR/RPMS" -name '*.rpm' | head -n 1)"
cp "$RPM_BUILT" "$OUT_ABS"
echo "Built RPM package: $OUT_ABS"
