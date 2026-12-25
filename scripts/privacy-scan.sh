#!/bin/sh
# Release gate: fail if private inputs or secrets could ship.
# Checks tracked files and, when present, the production build's client bundle.
# Usage: npm run scan:privacy   (run `npm run build` first to include the bundle check)
set -u
cd "$(dirname "$0")/.."
fail=0
note() { printf '%s\n' "$*"; }
bad() { note "FAIL: $*"; fail=1; }

# 1. No env files, raw CSVs outside labeled synthetic fixtures, local DB or private dirs in Git.
tracked=$(git ls-files)
echo "$tracked" | grep -E '(^|/)\.env' | grep -v '^\.env\.example$' && bad "env file tracked"
echo "$tracked" | grep -E '\.csv$' | grep -vE '^(fixtures/demo/|tests/e2e/fixtures/)' && bad "CSV tracked outside synthetic fixture folders"
echo "$tracked" | grep -E '^(private/|\.localdb/)' && bad "private or local database files tracked"
# Founder file names must never appear as tracked files.
echo "$tracked" | grep -E 'hotels_private\.csv|rates_private\.csv' && bad "founder CSV tracked"

# 2. No secret-looking values in tracked files (JWTs, Anthropic/Supabase/String style keys, private keys).
PATTERN='eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{10,}|sb_secret_[A-Za-z0-9_-]{10,}|sbp_[a-f0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|postgres(ql)?://[^:/@ ]+:[^@ ]{6,}@'
git grep -nIE "$PATTERN" -- . ':!package-lock.json' ':!scripts/privacy-scan.sh' && bad "secret-looking value in tracked files"

# 3. .env.example must contain names only.
grep -E '^[A-Z_]+=.+' .env.example | grep -vE '^(APP_MODE=demo|LIVE_RESEARCH_ENABLED=false|SCHEDULED_REFRESH_ENABLED=false)$' && bad ".env.example contains a value"

# 4. Every synthetic fixture file is labeled synthetic / uses reserved example domains only.
grep -rLiE 'synthetic|\.example' fixtures/demo --include='*.json' | grep . && bad "fixture JSON without a synthetic label"
grep -rhoE 'https?://[^",/ ]+' fixtures/demo tests/e2e/fixtures | grep -vE '\.example$|^https?://example\.com$' | sort -u | grep . && bad "fixture URL on a non-reserved domain"

# 5. Client bundle: no server-only variable names, and no value from the local env files.
if [ -d .next/static ]; then
  grep -rlE 'SUPABASE_SERVICE_ROLE_KEY|INTERNAL_JOB_SECRET|STRING_AI_API_KEY|ANTHROPIC_API_KEY|WHOP_API_KEY|WHOP_COMPANY_ID|DATABASE_URL|LOCAL_AUTH_PASSWORD' .next/static && bad "server-only variable name in client bundle"
  for f in .env.local .env; do
    [ -f "$f" ] || continue
    # values of 12+ chars only (skip booleans/modes); never print them
    sed -n 's/^[A-Z_]*=\(.\{12,\}\)$/\1/p' "$f" | while IFS= read -r v; do
      if grep -rlF -- "$v" .next/static >/dev/null 2>&1; then echo "FAIL: a value from $f appears in the client bundle"; exit 1; fi
    done || fail=1
  done
  note "client bundle checked (.next/static)"
else
  note "SKIPPED client bundle check: run \`npm run build\` first"
fi

[ "$fail" = 0 ] && note "privacy scan: PASS" || note "privacy scan: FAIL"
exit "$fail"
