#!/usr/bin/env bash
# Proves a release heading is independent of the clock. The release workflow
# either derives the heading day from the version or pins the release commit day.
set -euo pipefail
cd "$(dirname "$0")/.."
status=0

# The probe version deliberately differs from the clock.
probe=2026.1.2
expected="## ${probe} - 2026-01-02"
today="$(date -u +%Y-%m-%d)"
today_heading="## ${probe} - ${today}"

# The heading forms a CORRECT generator can produce for the probe version, used
# to bound the unflagged control. The date half is bound to the actual clock
# date, not to the `YYYY-MM-DD` shape: a shape-only match accepts an impossible
# date such as `2026-13-40` and a stale one such as last week's, and those are
# exactly the malformed date implementations this gate exists to catch. The only
# date an unflagged run may legitimately carry is today's, because deriving the
# date from the clock IS the defect the flag removes.
#
# The version is escaped before interpolation; unescaped, its dots match any
# character and `## 2026X1Y2` would be accepted as a heading for 2026.1.2.
probe_re=$(printf '%s' "$probe" | sed 's/[].[^$*\/]/\\&/g')
control_is_recognised() {
  printf '%s' "$1" | grep -qE "^## ${probe_re}(-[0-9]+)?( - ${today})?$"
}

# `--self-test` exercises the matcher against a fixed matrix and exits non-zero
# on any disagreement. Normal execution only ever sees the one heading THIS
# checkout's generator happens to emit, so without this the accept/reject
# boundaries are unexercised and can regress silently.
if [ "${1:-}" = "--self-test" ]; then
  self_status=0
  while IFS='|' read -r want heading; do
    [ -z "$want" ] && continue
    if control_is_recognised "$heading"; then got=accept; else got=reject; fi
    if [ "$got" = "$want" ]; then
      echo "ok - $want $heading"
    else
      echo "FAIL: expected $want, got $got for '$heading'" >&2; self_status=1
    fi
  done <<SELFTEST
accept|## ${probe}
accept|## ${probe}-2
accept|## ${probe} - ${today}
accept|## ${probe}-2 - ${today}
reject|## ${probe} - 2026-01-02
reject|## ${probe} - 2026-13-40
reject|## ${probe} - 1999-01-01
reject|## ${probe} - garbage
reject|## ${probe}.3
reject|## ${probe}-rc1
reject|## 2026.1.20 - ${today}
reject|## 9999.1.1 - garbage
reject|## 2026X1Y2
reject|
SELFTEST
  exit $self_status
fi
# Inspect executable package scripts and workflow steps per invocation.
node scripts/verify-release-changelog-invocations.ts || status=1

# In pm-changelog's own repository the generator is the build output, not a
# dependency, so resolve it in that order rather than assuming node_modules.
# Resolve the generator binary once. A function is used rather than a scalar
# variable because the publish-attestation auditor treats an unresolved
# variable in command position (e.g. `$bin ...`) as a potential publish path:
# it cannot prove the variable does not expand to `npm publish`, so it fails
# closed. A named function in command position is a literal program name, not
# an unresolved expansion, so the auditor can dismiss it as a non-publisher.
run_changelog() {
  if [ -x ./node_modules/.bin/pm-changelog ]; then ./node_modules/.bin/pm-changelog "$@"
  elif [ -f ./dist/cli.js ]; then node ./dist/cli.js "$@"
  else npx pm-changelog "$@"; fi
}
# The generator refuses a truncated workspace read rather than silently
# omitting entries, so the unbounded controls the real scripts pass are
# required here too.
# Every probe needs a heading even when the tracker has no visible items.
common=(--pm-root .agents/pm --stdout --include-empty --pm-bin ./node_modules/.bin/pm
        --pm-arg=--output-budget --pm-arg=unbounded
        --pm-arg=--output-limit --pm-arg=unbounded
        --release-version "$probe")

# Drain stdout so pipefail preserves a generator failure, even after a heading.
probe_heading() {
  run_changelog "${common[@]}" "$@" | awk '/^## / && !found { print; found=1 }'
}

with=$(probe_heading --date-from-version) || with=
without=$(probe_heading) || without=

if [ "$with" != "$expected" ]; then
  echo "FAIL: with --date-from-version expected '$expected', got '$with'" >&2; status=1
else
  echo "ok - with the flag the heading is version-derived: $with"
fi
# The unflagged run is the control: it proves the flag is doing the work.
# It must not be pinned to the clock form (`## <probe> - <today>`), which fails
# against pm-changelog 2026.9.2 -- that release stopped stamping the wall clock
# and emits the bare `## <probe>` instead. But it must not accept ANY differing
# heading either: a generator emitting a malformed heading, or one for the wrong
# version, would then be reported as "undated" and pass while proving nothing
# about the flag. So the control is an explicit allow-list of the two shapes a
# correct generator can produce for THIS probe version, and anything else fails.
# The bound is a GRAMMAR of the heading forms a correct generator produces for
# this probe version, not an enumerated list of spellings and not a delimiter
# class. Enumerating is too brittle -- the generator also emits a disambiguated
# `## <probe>-2` when a section for that version already exists. But merely
# excluding a trailing digit is far too permissive: `## <probe>.3` and
# `## <probe>-rc1` are OTHER versions, and `## <probe> - garbage` is a date
# position holding something that is not a date, which is exactly the shape a
# broken date implementation would emit. So: the bare version, an optional
# `-<n>` duplicate suffix, an optional ` - <today>` date, nothing else.
if [ -z "$without" ]; then
  echo "FAIL: without --date-from-version produced no heading, so the comparison proves nothing" >&2; status=1
elif [ "$without" = "$with" ]; then
  echo "FAIL: without --date-from-version the heading is already '$without', identical to the flagged run" >&2; status=1
elif ! control_is_recognised "$without"; then
  echo "FAIL: without --date-from-version expected a heading for ${probe} in a recognised form ('## ${probe}', optionally a '-<n>' duplicate suffix, optionally ' - ${today}'), got '$without' - the control cannot vouch for a heading form it does not recognise" >&2; status=1
elif [ "$without" = "$today_heading" ]; then
  echo "ok - without the flag the heading is clock-derived: $without (this is the defect the flag removes)"
else
  echo "ok - without the flag the heading is not version-derived: $without (this is the defect the flag removes)"
fi
# Use a pin distinct from the version and the clock for both supported spellings.
pin=2000-02-29
if [ "$pin" = "$today" ]; then pin=2004-02-29; fi
check_pin() {
  local heading
  if ! heading=$(probe_heading "$@"); then
    echo "FAIL: with $* the generator failed" >&2
    status=1
  elif [ "$heading" = "## ${probe} - ${pin}" ]; then
    echo "ok - with $* the heading uses the pinned day: $heading"
  else
    echo "FAIL: with $* expected '## ${probe} - ${pin}', got '$heading'" >&2
    status=1
  fi
}
check_pin --date-fallback "$pin"
check_pin "--date-fallback=$pin"
exit $status
