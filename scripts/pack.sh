#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# SPDX-FileCopyrightText: 2026 Fernando García Sanz

# Build the installable extension zip: dist/<uuid>.shell-extension.zip
# Files sit at the zip root, symlinks are dereferenced, and the schema
# is compiled from the staged copy. Needs: zip, glib-compile-schemas, python3.
set -eu

die() {
    echo "pack.sh: error: $*" >&2
    exit 1
}

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

command -v zip >/dev/null 2>&1 || die "'zip' is not installed (install the zip package)"
command -v glib-compile-schemas >/dev/null 2>&1 ||
    die "'glib-compile-schemas' is not installed (install libglib2.0-bin or glib2 tools)"
command -v python3 >/dev/null 2>&1 || die "'python3' is not installed"
[ -f README.md ] || die "README.md is missing from $root"

read_meta() {
    python3 -c 'import json, sys; print(json.load(open("metadata.json"))[sys.argv[1]])' "$1"
}
uuid=$(read_meta uuid) || die "could not read 'uuid' from metadata.json"
version=$(read_meta version-name) || die "could not read 'version-name' from metadata.json"

stage=$(mktemp -d) || die "could not create a temporary directory"
trap 'rm -rf "$stage"' EXIT INT TERM

for f in metadata.json extension.js naming.js sensors.js layout.js \
    stylesheet.css stylesheet-light.css stylesheet-dark.css LICENSE README.md; do
    [ -f "$f" ] || die "missing file: $f"
    cp -L "$f" "$stage/"
done

cp -RL icons "$stage/icons"

mkdir "$stage/schemas"
cp -L schemas/*.gschema.xml "$stage/schemas/"
glib-compile-schemas "$stage/schemas"

mkdir "$stage/setup"
cp -L setup/enable-sensors.sh "$stage/setup/"

mkdir -p dist
out="$root/dist/$uuid.shell-extension.zip"
rm -f "$out"
(cd "$stage" && zip -qr "$out" .)

echo "Built $out (version $version)"
