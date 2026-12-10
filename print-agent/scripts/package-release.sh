#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(node -p "require('$ROOT/package.json').version")"
RELEASE_DIR="$ROOT/release"
PACKAGE="cms-print-agent-v${VERSION}"
STAGING="$RELEASE_DIR/$PACKAGE"

rm -rf "$RELEASE_DIR"
mkdir -p "$STAGING/scripts"

cd "$ROOT"
npm run build
cp -R dist package.json package-lock.json .env.example README.md INSTALL_GUIDE.md "$STAGING/"
cp scripts/setup.cmd scripts/setup-windows.ps1 scripts/setup-unix.sh "$STAGING/scripts/"
chmod +x "$STAGING/scripts/setup-unix.sh"
printf '%s\n' "$VERSION" > "$STAGING/VERSION"

cd "$RELEASE_DIR"
zip -qr "${PACKAGE}.zip" "$PACKAGE"
tar -czf "${PACKAGE}.tar.gz" "$PACKAGE"

echo "Created: $RELEASE_DIR/${PACKAGE}.zip"
echo "Created: $RELEASE_DIR/${PACKAGE}.tar.gz"
echo 'Windows users: extract the ZIP and double-click scripts/setup.cmd.'
echo 'macOS/Linux users: extract the tarball and run ./scripts/setup-unix.sh.'
