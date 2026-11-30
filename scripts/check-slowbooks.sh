#!/bin/sh
# Runs the SlowBooks Pro reference fixture in a temporary checkout of the
# pinned release. It needs git and uv. See
# docs/plans/cloudflare-ledger-report-validation.md.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

git clone --quiet --depth 1 --branch v2.31.14 \
	https://github.com/VonHoltenCodes/SlowBooks-Pro-2026.git "$work/slowbooks"
cd "$work/slowbooks"
uv venv --quiet --python 3.12 "$work/venv"
# The pinned cryptography release has no wheel for each platform. A wheel of
# an earlier release avoids a Rust build and does not affect the reports.
echo 'cryptography>=44' > "$work/overrides.txt"
uv pip install --quiet --python "$work/venv/bin/python" \
	--override "$work/overrides.txt" --only-binary cryptography \
	-r requirements.txt -r requirements-dev.txt
cp "$root/docs/plans/fixtures/test_cloudflare_ledger_reference.py" tests/
DATABASE_URL='sqlite:///:memory:' "$work/venv/bin/python" -m pytest -q -p no:cacheprovider \
	tests/test_cloudflare_ledger_reference.py
