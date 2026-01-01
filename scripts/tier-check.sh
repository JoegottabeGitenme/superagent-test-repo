#!/bin/sh
# Usage: sh scripts/tier-check.sh <repo root>   (run inside a checkout of one commit)
py="$1/.venv/bin/python"
[ -x "$py" ] || py=python3
if "$py" -c "import pytest" 2>/dev/null; then
  exec "$py" -m pytest -q -p no:cacheprovider
fi
echo "pytest not installed: checking that every module imports"
exec "$py" -B -c "import numlab.roots, numlab.integrate, analysis"
