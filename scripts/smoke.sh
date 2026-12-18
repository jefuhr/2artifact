#!/bin/sh
# Live check: publish, fetch, password gate, delete. Needs ARTIFACT_TOKEN.
#   scripts/smoke.sh [base-url]
set -eu

base=${1:-${ARTIFACT_URL:?set ARTIFACT_URL or pass the base URL}}
: "${ARTIFACT_TOKEN:?set ARTIFACT_TOKEN}"
slug="smoke-$(date +%s)"
auth="Authorization: Bearer $ARTIFACT_TOKEN"
page='<!doctype html><meta name=viewport content="width=device-width"><title>smoke</title><p>smoke ok</p>'

fail() { echo "FAIL: $1" >&2; exit 1; }
status() { curl -sS -o /dev/null -w '%{http_code}' "$@"; }
cleanup() { curl -sS -o /dev/null -X DELETE -H "$auth" "$base/api/artifacts/$slug" || true; }
trap cleanup EXIT

[ "$(status -X POST "$base/api/artifacts" --data-binary "$page")" = 401 ] || fail "publish without a token should be 401"

curl -sS -f -X POST "$base/api/artifacts?slug=$slug" -H "$auth" -H 'Content-Type: text/html' \
	-H 'X-Artifact-Password: smoke-pw' --data-binary "$page" >/dev/null || fail "publish"
echo "published $base/$slug"

[ "$(status "$base/$slug")" = 401 ] || fail "password gate should be 401"
curl -sS -f -u ':smoke-pw' "$base/$slug" | grep -q 'smoke ok' || fail "fetch with password"
curl -sS -f -H "$auth" "$base/api/artifacts" | grep -q "\"$slug\"" || fail "list"

cleanup
[ "$(status "$base/$slug")" = 404 ] || fail "deleted artifact should be 404"
echo "smoke ok"
