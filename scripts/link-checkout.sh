#!/bin/sh
# Develop against a matbot source checkout instead of the published packages: link each matbot package
# this plugin uses, and the checkout's TypeScript and Node types, into node_modules. The links resolve to
# the checkout's real paths, so the checkout's own packages and this plugin load ONE copy of each
# singleton (plugin-api, core). `npm install` replaces them with the published packages.
set -e
here=$(cd "$(dirname "$0")/.." && pwd)
matbot=$(cd "${1:-$here/../matbot}" && pwd)
mods="$here/node_modules"
mkdir -p "$mods/@matatbread" "$mods/@types"
link() { rm -rf "$2"; ln -s "$1" "$2"; echo "$2 -> $1"; }
link "$matbot/plugin-api"               "$mods/@matatbread/matbot-plugin-api"
link "$matbot/core"                     "$mods/@matatbread/matbot-core"
link "$matbot/host-node"                "$mods/@matatbread/matbot-host-node"
link "$matbot/plugins/storage/sqlite"   "$mods/@matatbread/matbot-storage-sqlite"
link "$matbot/plugins/storage/profiles" "$mods/@matatbread/matbot-storage-profiles"
link "$matbot/plugins/storage/filesystem" "$mods/@matatbread/matbot-storage-filesystem"
link "$(realpath "$matbot/plugins/storage/sqlite/node_modules/typescript")" "$mods/typescript"
link "$(realpath "$matbot/plugins/storage/sqlite/node_modules/@types/node")" "$mods/@types/node"
mkdir -p "$mods/.bin" && link "../typescript/bin/tsc" "$mods/.bin/tsc"
