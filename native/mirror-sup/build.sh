#!/bin/bash
# Builds dwsup, the direct-child PTY supervisor. System clang only; output goes to native/mirror-sup/build/.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p build
clang -std=c11 -Wall -Wextra -Wpedantic -Werror -O2 -o build/dwsup dwsup.c
echo "built native/mirror-sup/build/dwsup"
