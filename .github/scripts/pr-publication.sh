# Shared by the gated sync and closeout workflows. Source from job.workflow_sha,
# never from the caller checkout or from the installed extension version.

# Print only the last response's status/rate headers, never the API trace.
# gh pr does not expose response headers except through GH_DEBUG=api.
pr_response_headers() {
  awk '
    /^< HTTP\/[0-9.]+ [0-9][0-9][0-9]([[:space:]]|$)/ { status=$3; after=remaining=reset=""; headers=1; next }
    !/^< [[:alnum:]-]+:/ { headers=0 }
    headers && tolower($2) == "retry-after:" { after=$3 }
    headers && tolower($2) == "x-ratelimit-remaining:" { remaining=$3 }
    headers && tolower($2) == "x-ratelimit-reset:" { reset=$3 }
    END { printf "%s|%s|%s|%s\n", status, after, remaining, reset }
  ' "$1"
}

# Run one PR operation with at most four sends and a shared 90-second deadline.
# A mutation callback revalidates the target before each resend and can return
# 10 when the desired effect is already visible. Nested reads share the clock.
pr_retry() (
  local operation="$1" reconcile="$2" attempt=0 status output detail http after remaining reset
  shift 2
  local -a pr_args=("$@")
  local pr_deadline="${pr_deadline:-$((SECONDS + 90))}"
  local trace delay time_left callback_status exhausted=1 reason="retry budget exhausted"
  trace="$(mktemp)" || return 1
  trap 'rm -f -- "$trace"' EXIT
  while (( attempt < 4 )); do
    time_left=$((pr_deadline - SECONDS))
    (( time_left > 0 )) || break
    (( time_left <= 15 )) || time_left=15
    attempt=$((attempt + 1))
    # Keep both the raw errors and verbose API traffic out of the workflow log.
    if output="$(GH_DEBUG=api GH_PROMPT_DISABLED=1 NO_COLOR=1 CLICOLOR_FORCE=0 timeout --kill-after=1s "${time_left}s" gh "${pr_args[@]}" 2>"$trace")"; then
      printf '%s' "$output"
      return 0
    else
      status=$?
    fi
    IFS='|' read -r http after remaining reset < <(pr_response_headers "$trace")
    # Discard request/response bodies before classifying the terminal diagnostic.
    detail="$(awk '/^\* Request at / { active=1; text=""; next }
      /^\* Request took [0-9]/ { active=0; next }
      !active { text=text $0 "\n" }
      END { printf "%s", text }' "$trace")"
    # Some gh versions or transport errors describe HTTP status only in the error.
    # An explicit refusal takes precedence over incidental timeout/rate-limit text.
    if [[ -z "$http" ]]; then
      http="$(sed -nE 's/^(gh: |GraphQL: )?HTTP ([0-9]{3})([^0-9].*|$)/\2/p; s/^(gh: |GraphQL: ).* \(HTTP ([0-9]{3})\)$/\2/p' <<< "$detail" | tail -n 1)"
    fi
    delay=$((1 << (attempt - 1)))
    reason="GitHub CLI refused the operation"
    if [[ "$operation" == "PR create" || "$operation" == "PR edit" ]]; then
      reason="GitHub refused to create or update the PR"
    fi
    if grep -qiF 'Body is too long' <<< "$detail"; then
      reason="GitHub rejected the PR body as too long (maximum 65,536 characters)"
      if [[ "$SYNC_BRANCH" == pm-github/closeout ]]; then
        reason="GitHub rejected the closeout PR body as too long (maximum 65,536 characters)"
      fi
    elif grep -qiE 'resource not accessible by integration|not permitted to create or approve pull requests' <<< "$detail"; then
      reason="PR publication refused. The token requires contents:write and pull-requests:write, and repository settings must allow Actions to create PRs"
    fi
    if [[ "$http" == 429 || ( "$http" == 403 && ( -n "$after" || "$remaining" == 0 ) ) ]] ||
       { [[ -z "$http" || "$http" == 200 || "$http" == 403 ]] &&
         grep -qiE 'secondary rate limit|rate[- ]limit (exceeded|reached)|too many requests' <<< "$detail"; }; then
      reason="GitHub rate-limited the PR operation"
      [[ "$SYNC_BRANCH" != pm-github/closeout ]] || reason="GitHub rate-limited the closeout PR operation"
      if [[ -z "$after" && "$remaining" == 0 ]]; then
        [[ "$reset" =~ ^[0-9]{1,12}$ ]] || break
        delay=$((10#$reset - $(date +%s)))
        (( delay > 0 )) || delay=1
      elif [[ -z "$after" ]]; then
        delay=$((60 * delay))
      fi
    elif [[ "$http" == 4[0-9][0-9] ]]; then
      reason="HTTP $http. $reason"
      exhausted=0
      break
    elif [[ "$http" == 5[0-9][0-9] ]]; then
      reason="HTTP $http"
    elif [[ "$status" == 124 || "$status" == 137 ]] ||
         grep -qiE 'timed? out|timeout|context deadline exceeded|deadline exceeded' <<< "$detail"; then
      reason="GitHub PR operation timed out"
    else
      exhausted=0
      break
    fi
    if [[ "$after" =~ ^[0-9]{1,3}$ ]]; then
      delay=$((10#$after > delay ? 10#$after : delay))
    elif [[ -n "$after" ]]; then
      # Do not retry early when the server's delay cannot fit or be verified.
      break
    fi
    (( attempt < 4 && SECONDS + delay < pr_deadline )) || break
    sleep "$delay" || break
    if [[ -n "$reconcile" ]]; then
      callback_status=0
      "$reconcile" || callback_status=$?
      case "$callback_status" in
        0) ;;
        10) return 0 ;;
        *) return 1 ;;
      esac
    fi
  done
  local remedy="Rerun the workflow after GitHub recovers."
  if (( ! exhausted )); then
    remedy="Correct the refusal before rerunning."
  else
    reason="retry budget exhausted: $reason"
  fi
  printf '::error::%s failed after %s attempt(s) (%s). %s%s\n' \
    "$operation" "$attempt" "$reason" "${pr_recovery_note:-}" "$remedy" >&2
  return 1
)

# Get only open PRs for the owned repository and head branch. Disarm intentionally
# inventories every base so old requests can be revoked even after a base rename.
owned_open_prs() {
  local data
  local -a filters=(--head "$SYNC_BRANCH" --state open --limit 100)
  [[ -z "$1" ]] || filters+=(--base "$1")
  data="$(pr_retry "$2" "" pr list -R "$REPOSITORY" "${filters[@]}" \
    --json "number,headRepository,headRepositoryOwner,isCrossRepository,headRefName,headRefOid,baseRefName$3")" || return 1
  jq -ce --arg repo "$REPOSITORY" --arg head "$SYNC_BRANCH" --arg base "$1" '
    if type != "array" or length >= 100 then error("Incomplete PR inventory") else
      [.[] | select(.isCrossRepository == false and
        (.headRepositoryOwner.login + "/" + .headRepository.name) == $repo and
        .headRefName == $head and ($base == "" or .baseRefName == $base)) |
        if (.number | type == "number" and . > 0 and floor == .)
          and (.baseRefName | type == "string" and length > 0)
          and (.headRefOid | type == "string" and test("^[0-9a-f]{40}$"))
        then . else error("Invalid owned PR identity") end]
    end' <<< "$data" 2>/dev/null || {
    echo "::error::Cannot verify the owned PR inventory. Inspect the automation PR and rerun." >&2
    return 1
  }
}

# Select a single owned PR at the expected revision. A different head is a
# refusal, not an empty lookup that could authorize creating another PR.
own_open_pr() {
  local matches
  matches="$(owned_open_prs "$DEFAULT_BRANCH" "$1" "${3:-}")" || return 1
  jq -ce --arg head "$2" '
    if length == 0 then {} elif length == 1 and ($head == "" or .[0].headRefOid == $head)
    then .[0] else error("Unexpected owned PR") end' <<< "$matches" 2>/dev/null || {
    printf '::error::Cannot verify the owned automation PR at the expected head. %sInspect the PR and rerun.\n' "${pr_recovery_note:-}" >&2
    return 1
  }
}

# Reconcile a lost create/edit response by reading the same owned PR and
# comparing the intended payload. Never convert a failed edit to a create.
reconcile_pr_write() {
  local candidate number
  candidate="$(own_open_pr "Reconcile PR $pr_action" "$pushed_head" ",body,title")" || return 1
  number="$(jq -r '.number // empty' <<< "$candidate")" || return 1
  if [[ -z "$number" && "$pr_action" == create ]]; then
    verify_pushed_pr_head
    return $?
  fi
  if [[ -z "$number" || ( "$pr_action" == edit && "$number" != "$pr_number" ) ]]; then
    echo "::error::The owned PR changed during publication. Inspect the PR and rerun." >&2
    return 1
  fi
  if jq -e --rawfile body "$body_file" --arg title "$desired_title" '
      (.body | sub("\n+$"; "")) == ($body | sub("\n+$"; "")) and
      ($title == "" or .title == $title)' <<< "$candidate" >/dev/null 2>&1; then
    printf '%s\n' "$number"
    return 10
  fi
  if [[ "$pr_action" == create ]]; then
    # Another successful create is never permission to re-create or overwrite
    # a different proposal.
    echo "::error::An owned PR exists with different publication metadata. Inspect the PR and rerun." >&2
    return 1
  fi
}

# A missing PR is not proof the pushed branch is still ours.
verify_pushed_pr_head() {
  local ref="refs/heads/$SYNC_BRANCH" actual limit=10
  if [[ -n "${pr_deadline:-}" ]] && (( pr_deadline - SECONDS < limit )); then
    limit=$((pr_deadline - SECONDS))
  fi
  (( limit > 0 )) &&
    actual="$(timeout --kill-after=1s "${limit}s" git ls-remote --exit-code origin "$ref" 2>/dev/null)" &&
    [[ "$actual" == "$pushed_head"$'\t'"$ref" ]] || {
    printf '::error::Cannot verify the automation branch head. %sInspect the branch and rerun.\n' "$pr_recovery_note" >&2
    return 1
  }
}

# Create/update, then independently read back the PR number and exact pushed
# head before handing off to CI. Sync keeps existing PR titles unchanged.
publish_owned_pr() {
  local title="$1" body_file="$2" update_title="$3" pushed_head="$4" recovery="$5"
  local pr_recovery_note="Pushed head $pushed_head was left in place. $recovery "
  local candidate pr_number pr_action desired_title final_number receipt prefix
  local -a operands=()
  candidate="$(own_open_pr "Initial owned PR lookup" "$pushed_head")" || return 1
  pr_number="$(jq -r '.number // empty' <<< "$candidate")" || return 1
  if [[ -z "$pr_number" ]]; then
    verify_pushed_pr_head || return 1
    pr_action=create
    desired_title="$title"
    operands=(--base "$DEFAULT_BRANCH" --head "$SYNC_BRANCH" --title "$title")
  else
    pr_action=edit
    desired_title="$update_title"
    operands=("$pr_number")
    [[ -z "$update_title" ]] || operands+=(--title "$update_title")
  fi
  receipt="$(pr_retry "PR $pr_action" reconcile_pr_write pr "$pr_action" "${operands[@]}" -R "$REPOSITORY" --body-file "$body_file")" || return 1
  if [[ "$pr_action" == create ]]; then
    # gh create returns the URL. A reconciled create returns the observed number.
    prefix="${GITHUB_SERVER_URL:-https://github.com}/$REPOSITORY/pull/"
    pr_number="${receipt#"$prefix"}"
    if [[ ! "$pr_number" =~ ^[0-9]+$ ]]; then
      printf '::error::Cannot verify the created PR receipt. %sInspect the PR and rerun.\n' "$pr_recovery_note" >&2
      return 1
    fi
  fi
  candidate="$(own_open_pr "Final owned PR lookup" "$pushed_head")" || return 1
  final_number="$(jq -r '.number // empty' <<< "$candidate")" || return 1
  if [[ ! "$final_number" =~ ^[0-9]+$ || ( -n "$pr_number" && "$final_number" != "$pr_number" ) ]]; then
    printf '::error::Cannot resolve the owned automation PR number. %sInspect the PR and rerun.\n' "$pr_recovery_note" >&2
    return 1
  fi
  printf '%s\n' "$final_number"
}

# A lost close response may have applied the comment but not the close. In that
# case retry just the close, after confirming the same owned PR is still open.
reconcile_pr_close() {
  local current
  current="$(own_open_pr "Reconcile PR close" "$head" ",comments")" || return 1
  if [[ "$current" == '{}' ]]; then return 10; fi
  if [[ "$(jq -r .number <<< "$current")" != "$number" ]]; then
    echo "::error::The owned PR changed while closing it. Inspect the PR and rerun." >&2
    return 1
  fi
  if jq -e --arg body "$comment" 'any(.comments[]?; .body == $body)' <<< "$current" >/dev/null; then
    pr_args=(pr close "$number" -R "$REPOSITORY")
  elif ! jq -e '.comments | type == "array" and length < 100' <<< "$current" >/dev/null; then
    echo "::error::Cannot verify whether the closing comment was posted. Inspect the PR and rerun." >&2
    return 1
  fi
}

# No-op publications close stale owned proposals without pushing or dispatching.
close_own_open_pr() {
  local comment="$1" candidate number head
  candidate="$(own_open_pr "No-op owned PR lookup" "$SYNC_LEASE")" || return 1
  [[ "$candidate" != '{}' ]] || return 0
  number="$(jq -r .number <<< "$candidate")" || return 1
  head="$(jq -r .headRefOid <<< "$candidate")" || return 1
  pr_retry "PR close" reconcile_pr_close pr close "$number" -R "$REPOSITORY" --comment "$comment" >/dev/null
}

# Revoke only the originally observed request, on the same numbered PR/head.
reconcile_pr_disarm() {
  local current
  current="$(own_open_pr "Reconcile closeout PR disarm" "$head" ",autoMergeRequest")" || return 1
  if [[ "$current" == '{}' ]]; then return 10; fi
  if [[ "$(jq -r .number <<< "$current")" != "$number" ]]; then
    echo "::error::The owned PR changed while disarming it. Inspect the PR and rerun." >&2
    return 1
  fi
  if jq -e '.autoMergeRequest == null' <<< "$current" >/dev/null; then return 10; fi
}

# Disarm uses the fixed branch of the calling repository, even when the input
# repository or the caller ref is invalid. No other branch is eligible.
disarm_closeout_prs() {
  local REPOSITORY="$CALLING_REPOSITORY" SYNC_BRANCH="pm-github/closeout"
  local candidates number head DEFAULT_BRANCH
  candidates="$(owned_open_prs "" "Closeout open PR lookup" ",autoMergeRequest")" || return 1
  while IFS=$'\t' read -r number head DEFAULT_BRANCH; do
    [[ -n "$number" ]] || continue
    pr_retry "Disarm closeout PR" reconcile_pr_disarm pr merge "$number" -R "$REPOSITORY" --disable-auto >/dev/null || return 1
  done < <(jq -r '.[] | select(.autoMergeRequest != null) | [.number, .headRefOid, .baseRefName] | @tsv' <<< "$candidates")
}
