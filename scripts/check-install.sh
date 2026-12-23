#!/bin/bash
# Pack the CLI and install it with npm the way a customer does. 1.0.2 was published with `link:`
# dependencies, so npm could not install it and nothing here noticed.
set -euo pipefail
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
pnpm build >/dev/null
npm pack --silent --pack-destination "$dir" >/dev/null
npm install --global --prefix "$dir/prefix" "$dir"/*.tgz
TRACEBACK_CONFIG_DIR="$dir/config" "$dir/prefix/bin/traceback" --version
