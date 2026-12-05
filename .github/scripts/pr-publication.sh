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

# Discard request/response bodies before classifying the terminal diagnostic.
pr_response_detail() {
  awk '/^\* Request at / { active=1; text=""; next }
    /^\* Request took [0-9]/ { active=0; next }
    !active { text=text $0 "\n" }
    END { printf "%s", text }' "$1"
}

# Literal executable paths and timeout operands let the release attestation
# gate prove these paths do not hide an unreviewed publisher.
pr_exec() {
  local limit="$1"
  shift
  if (( limit >= 15 )); then
    timeout --signal=KILL 15s gh "$@"
  elif (( limit >= 5 )); then
    timeout --signal=KILL 5s gh "$@"
  else
    timeout --signal=KILL 1s gh "$@"
  fi
}

# Classification is independent of the operation. Explicit refusals outrank
# rate-limit evidence, and definitive HTTP errors outrank incidental text.
pr_failure_class() {
  local http="$1" after="$2" remaining="$3" status="$4" detail="$5"
  if grep -qiE 'resource not accessible by (integration|personal access token)|not permitted to create or approve pull requests|insufficient (permissions|scopes)|must have (admin|write) (access|permissions)|permission denied|access denied|not (authorized|allowed) to (create|approve|edit|close|merge|disable)' <<< "$detail"; then
    printf permission
  elif grep -qiF 'Body is too long' <<< "$detail"; then
    printf body
  elif [[ "$http" == 429 || ( "$http" == 403 && ( -n "$after" || "$remaining" == 0 ) ) ]] ||
       { [[ -z "$http" || "$http" == 200 || "$http" == 403 ]] &&
         grep -qiE 'secondary rate limit|rate[- ]limit (exceeded|reached)|too many requests' <<< "$detail"; }; then
    printf rate
  elif [[ "$http" == 408 || "$http" == 5[0-9][0-9] ]]; then
    printf transient
  elif [[ "$http" == 4[0-9][0-9] ]]; then
    printf refused
  elif [[ "$status" == 124 || "$status" == 137 ]] ||
       grep -qiE 'timed? out|timeout|deadline exceeded|connection (reset|refused|closed|aborted)|broken pipe|unexpected EOF|: EOF([[:space:]]|$)|^EOF$|error connecting to|no such host|temporary failure in name resolution|network is unreachable|TLS handshake|^GraphQL:.*(internal (server )?error|something went wrong|temporar(il)?y|service unavailable|bad gateway|could not resolve to a node temporarily)' <<< "$detail"; then
    printf transient
  else
    printf unknown
  fi
}

# Reconciliation callbacks can return 10 when the desired effect is visible.
pr_reconcile() {
  case "$1" in
    reconcile_pr_write) reconcile_pr_write ;;
    reconcile_pr_close) reconcile_pr_close ;;
    reconcile_pr_disarm) reconcile_pr_disarm ;;
    *) return 2 ;;
  esac
}

# One operation gets at most four sends and a 90-second deadline. Nested
# reconciliation reads share the clock. Return 2 for definitive refusal, 3
# for a rate-limit wait, and 1 for other failures.
pr_retry() (
  local operation="$1" reconcile="$2" attempt=0 status output detail http after remaining reset
  shift 2
  local -a pr_args=("$@")
  local pr_deadline="${pr_deadline:-$((SECONDS + 90))}"
  local trace delay time_left callback_status can_resend wait_before_request class=transient reason="no time remaining" ambiguous=0
  trace="$(mktemp)" || return 1
  trap 'rm -f -- "$trace"' EXIT
  while (( attempt < 4 )); do
    time_left=$((pr_deadline - SECONDS))
    # Leave a read window even if the last mutation uses its entire timeout.
    [[ -z "$reconcile" ]] || time_left=$((time_left - 5))
    (( time_left > 0 )) || break
    attempt=$((attempt + 1))
    delay=$((1 << (attempt - 1)))
    after=
    # Keep both the raw errors and verbose API traffic out of the workflow log.
    if output="$(GH_DEBUG=api GH_PROMPT_DISABLED=1 NO_COLOR=1 CLICOLOR_FORCE=0 pr_exec "$time_left" "${pr_args[@]}" 2>"$trace")"; then
      if [[ "${pr_readback:-}" != inventory ]]; then
        printf '%s' "$output"
        return 0
      fi
      if read_pr_inventory "$output"; then return 0; else status=$?; fi
      [[ "$status" == 4 ]] || return "$status"
      class=transient
      reason="Cannot verify the owned automation PR at the expected head"
    else
      status=$?
      IFS='|' read -r http after remaining reset < <(pr_response_headers "$trace")
      detail="$(pr_response_detail "$trace")"
      # Some gh versions describe HTTP status only in the terminal diagnostic.
      if [[ -z "$http" ]]; then
        http="$(sed -nE 's/^(gh: |GraphQL: )?HTTP ([0-9]{3})([^0-9].*|$)/\2/p; s/^(gh: |GraphQL: ).* \(HTTP ([0-9]{3})\)$/\2/p' <<< "$detail" | tail -n 1)"
      fi
      class="$(pr_failure_class "$http" "$after" "$remaining" "$status" "$detail")"
      if [[ "$class" == rate ]]; then
        reason="GitHub rate-limited the PR operation"
        [[ "$SYNC_BRANCH" != pm-github/closeout ]] || reason="GitHub rate-limited the closeout PR operation"
        if [[ -z "$after" && "$remaining" == 0 ]]; then
          [[ "$reset" =~ ^[0-9]{1,12}$ ]] || break
          delay=$((10#$reset - $(date +%s)))
          (( delay > 0 )) || delay=1
        elif [[ -z "$after" ]]; then
          delay=$((60 * delay))
        fi
      elif [[ "$class" == transient ]]; then
        if [[ "$http" == 408 || "$http" == 5[0-9][0-9] ]]; then
          reason="HTTP $http"
        else
          reason="GitHub PR transport or GraphQL request failed transiently"
        fi
        ambiguous=1
      elif [[ "$class" == permission ]]; then
        reason="${http:+HTTP $http. }PR publication refused. The token requires contents:write and pull-requests:write, and repository settings must allow Actions to create PRs"
        break
      elif [[ "$class" == body ]]; then
        reason="GitHub rejected the PR body as too long (maximum 65,536 characters)"
        if [[ "$SYNC_BRANCH" == pm-github/closeout ]]; then
          reason="GitHub rejected the closeout PR body as too long (maximum 65,536 characters)"
        fi
        break
      elif [[ "$class" == refused ]]; then
        reason="HTTP $http. GitHub CLI refused the operation"
        if [[ "$operation" == "PR create" || "$operation" == "PR edit" ]]; then
          reason="HTTP $http. GitHub refused to create or update the PR"
        fi
        # After an ambiguous create, a duplicate refusal may be the first
        # evidence that the earlier write applied. Read only; never resend.
        if [[ "$http" == 422 && "$operation" == "PR create" ]] && (( ambiguous )); then
          if [[ -n "$after" ]]; then
            reason="$reason. Retry-After prevents immediate reconciliation"
            class=rate
            break
          fi
          callback_status=0
          reconcile_pr_write || callback_status=$?
          [[ "$callback_status" != 10 ]] || return 0
          [[ "$callback_status" != 3 ]] || return 3
          reason="$reason after an ambiguous create"
        fi
        break
      else
        reason="GitHub CLI failed with an unrecognized diagnostic"
        break
      fi
    fi
    if [[ "$after" =~ ^[0-9]{1,3}$ ]]; then
      delay=$((10#$after > delay ? 10#$after : delay))
    elif [[ -n "$after" ]]; then
      reason="$reason. Cannot verify Retry-After"
      class=rate
      break
    fi
    can_resend=0
    wait_before_request=0
    if (( attempt < 4 && SECONDS + delay + 5 < pr_deadline )); then
      can_resend=1
      wait_before_request=1
    elif [[ -n "$after" && -n "$reconcile" && "$class" != rate ]] && (( SECONDS + delay < pr_deadline )); then
      # There is room for a read only, and the server's wait still applies.
      wait_before_request=1
    elif [[ "$class" == rate || -n "$after" || -z "$reconcile" ]]; then
      if [[ -n "$after" ]]; then
        reason="$reason. Retry-After prevents a follow-up within the retry budget"
        class=rate
      fi
      break
    fi
    if (( wait_before_request )) && ! sleep "$delay"; then
      if [[ -n "$after" || "$class" == rate ]]; then
        reason="$reason. The required provider wait was interrupted"
        class=rate
      fi
      break
    fi
    if [[ -n "$reconcile" ]] && (( ambiguous || can_resend )); then
      callback_status=0
      pr_reconcile "$reconcile" || callback_status=$?
      [[ "$callback_status" != 10 ]] || return 0
      [[ "$callback_status" == 0 ]] || return "$callback_status"
    fi
    # A final read can fit even when waiting and then resending cannot.
    (( can_resend )) || break
  done
  local remedy="Rerun the workflow after GitHub recovers."
  if [[ "$class" == permission || "$class" == body || "$class" == refused ]]; then
    remedy="Correct the refusal before rerunning."
    if [[ "$reason" == *"after an ambiguous create" ]]; then
      remedy="Inspect the automation PR and rerun if GitHub has not yet exposed the applied create."
    fi
  elif [[ "$class" == rate || "$class" == transient ]]; then
    reason="retry budget exhausted: $reason"
  fi
  printf '::error::%s failed after %s attempt(s) (%s). %s%s\n' \
    "$operation" "$attempt" "$reason" "${pr_recovery_note:-}" "$remedy" >&2
  if [[ "$class" == rate ]]; then
    # Propagate the outstanding provider wait even when publication or a
    # nested read, not the early disarm, was the operation that received it.
    if [[ "$SYNC_BRANCH" == pm-github/closeout && -n "${GITHUB_ENV:-}" ]]; then
      printf 'CLOSEOUT_DISARM_NO_RETRY=true\n' >> "$GITHUB_ENV"
    fi
    return 3
  fi
  if [[ "$class" == permission || "$class" == body || "$class" == refused ]]; then return 2; fi
  return 1
)

# Filter on the server before pagination, then independently check the head
# and base repository and refs. Disarm intentionally inventories all bases.
owned_open_prs() {
  local pr_inventory_base="$1" pr_readback=inventory
  local -a filters=(-f "head=${REPOSITORY%%/*}:$SYNC_BRANCH" -f state=open -F per_page=100)
  [[ -z "$pr_inventory_base" ]] || filters+=(-f "base=$pr_inventory_base")
  pr_retry "$2" "" api "repos/$REPOSITORY/pulls" --method GET --paginate "${filters[@]}"
}

read_pr_inventory() {
  local data
  data="$(jq -ces --arg repo "$REPOSITORY" --arg head "$SYNC_BRANCH" --arg base "$pr_inventory_base" '
    if type != "array" or length == 0 or any(.[]; type != "array") then error("Invalid PR pages") else
      [.[][] | select(.head.repo.full_name == $repo and .base.repo.full_name == $repo and
        .state == "open" and .head.ref == $head and ($base == "" or .base.ref == $base)) |
        if (.number | type == "number" and . > 0 and floor == .)
          and (.base.ref | type == "string" and length > 0)
          and (.head.sha | type == "string" and test("^[0-9a-f]{40}$"))
        then {number, title, body, headRefOid: .head.sha, baseRefName: .base.ref, autoMergeRequest: .auto_merge}
        else error("Invalid owned PR identity") end]
    end' <<< "$1" 2>/dev/null)" || {
    echo "::error::Cannot verify the owned PR inventory. Inspect the automation PR and rerun." >&2
    return 2
  }
  if [[ -n "${pr_inventory_expected_head:-}" ]] && jq -e --arg head "$pr_inventory_expected_head" \
      'length == 1 and .[0].headRefOid != $head' <<< "$data" >/dev/null; then
    return 4
  fi
  printf '%s' "$data"
}

# Select a single owned PR at the expected revision. A different head is a
# refusal, not an empty lookup that could authorize creating another PR.
own_open_pr() {
  local matches pr_inventory_expected_head="$2"
  matches="$(owned_open_prs "$DEFAULT_BRANCH" "$1")" || return "$?"
  jq -ce 'if length == 0 then {} elif length == 1 then .[0] else error("Unexpected owned PR") end' \
    <<< "$matches" 2>/dev/null || {
    printf '::error::Cannot verify the owned automation PR at the expected head. %sInspect the PR and rerun.\n' "${pr_recovery_note:-}" >&2
    return 2
  }
}

# Reconcile a lost create/edit response by reading the same owned PR and
# comparing the intended payload. Never convert a failed edit to a create.
reconcile_pr_write() {
  local candidate number
  candidate="$(own_open_pr "Reconcile PR $pr_action" "$pushed_head")" || return "$?"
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
    if [[ "$pr_action" == create ]]; then
      printf '%s/%s/pull/%s\n' "${GITHUB_SERVER_URL:-https://github.com}" "$REPOSITORY" "$number"
    fi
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
  if (( limit >= 10 )); then
    actual="$(timeout --signal=KILL 10s git ls-remote --exit-code origin "$ref" 2>/dev/null)" || actual=""
  elif (( limit >= 5 )); then
    actual="$(timeout --signal=KILL 5s git ls-remote --exit-code origin "$ref" 2>/dev/null)" || actual=""
  else
    actual=""
  fi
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
    # A direct or reconciled create returns the same repository-qualified URL.
    prefix="${GITHUB_SERVER_URL:-https://github.com}/$REPOSITORY/pull/"
    pr_number="${receipt#"$prefix"}"
    if [[ "$receipt" != "$prefix"* || ! "$pr_number" =~ ^[1-9][0-9]*$ ]]; then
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

# Read the exact PR by number without a base filter. A retargeted open PR is not
# equivalent to a closed PR, and must not be mutated under the old identity.
view_owned_pr() {
  local data pr_readback=
  data="$(pr_retry "$1" "" pr view "$number" -R "$REPOSITORY" \
    --json "number,state,headRepository,headRepositoryOwner,isCrossRepository,headRefName,headRefOid,baseRefName$2")" || return "$?"
  jq -ce --argjson number "$number" --arg repo "$REPOSITORY" --arg branch "$SYNC_BRANCH" \
    --arg base "$DEFAULT_BRANCH" --arg head "$head" '
      select(.number == $number and .isCrossRepository == false and
        (.headRepositoryOwner.login + "/" + .headRepository.name) == $repo and
        .headRefName == $branch and .headRefOid == $head and .baseRefName == $base and
        (.state == "OPEN" or .state == "CLOSED" or .state == "MERGED"))' <<< "$data" 2>/dev/null || {
    echo "::error::The owned PR identity changed during reconciliation. Inspect the PR and rerun." >&2
    return 2
  }
}

# A lost close response may have applied the comment but not the close. In that
# case retry just the close, after confirming the same owned PR is still open.
reconcile_pr_close() {
  local current
  current="$(view_owned_pr "Reconcile PR close" ",comments")" || return "$?"
  if jq -e '.state != "OPEN"' <<< "$current" >/dev/null; then return 10; fi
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
  pr_retry "PR close" reconcile_pr_close pr close "$number" -R "$REPOSITORY" --comment "$comment" >/dev/null || return 1
}

# Revoke only the originally observed request, on the same numbered PR/head.
reconcile_pr_disarm() {
  local current
  current="$(view_owned_pr "Reconcile closeout PR disarm" ",autoMergeRequest")" || return "$?"
  if jq -e '.state != "OPEN" or .autoMergeRequest == null' <<< "$current" >/dev/null; then return 10; fi
}

# Disarm uses the fixed branch of the calling repository, even when the input
# repository or the caller ref is invalid. No other branch is eligible.
disarm_closeout_prs() {
  local REPOSITORY="$CALLING_REPOSITORY" SYNC_BRANCH="pm-github/closeout"
  local candidates number head DEFAULT_BRANCH status=0 result=0
  local refused="${CLOSEOUT_DISARM_REFUSED_PRS:-}"
  candidates="$(owned_open_prs "" "Closeout open PR lookup")" || {
    status=$?
    if (( status == 2 )); then
      printf 'CLOSEOUT_DISARM_LOOKUP_REFUSED=true\n' >> "$GITHUB_ENV"
    fi
    return "$status"
  }
  while IFS=$'\t' read -r number head DEFAULT_BRANCH; do
    [[ -n "$number" && ",$refused," != *",$number,"* ]] || continue
    status=0
    pr_retry "Disarm closeout PR" reconcile_pr_disarm pr merge "$number" -R "$REPOSITORY" --disable-auto >/dev/null || status=$?
    case "$status" in
      0) ;;
      2)
        refused="${refused:+$refused,}$number"
        printf 'CLOSEOUT_DISARM_REFUSED_PRS=%s\n' "$refused" >> "$GITHUB_ENV"
        result=1
        ;;
      3) return 3 ;;
      *) result=1 ;;
    esac
  done < <(jq -r '.[] | select(.autoMergeRequest != null) | [.number, .headRefOid, .baseRefName] | @tsv' <<< "$candidates")
  return "$result"
}
