#!/usr/bin/env bash
# Trusted controller; execute only a reviewed version of this file as dev.
set -Eeuo pipefail
umask 077
REPO=serhii-korobchenko/clawdbot-railway-template
BRANCH=feature/prorok-candidate-quarantine-v3
RUNNER=ci-runner
RESULTS=/workspace/openclaw-ci/results
die() { echo "CI ERROR: $*" >&2; exit 1; }
require_controller() {
  [[ $(id -un) == dev && $(id -u) == 10001 ]] || die 'Run as Workstation dev (UID 10001)'
  [[ $(stat -c %U /workspace) == dev ]] || die 'Unexpected workspace owner'
  sudo -n true || die 'Noninteractive sudo required'
}
check_isolation() {
  [[ $(id -u "$RUNNER") != 0 ]] || die 'Runner must not be root'
  [[ $(sudo -n -u "$RUNNER" -- id -u) == $(id -u "$RUNNER") ]] || die 'Runner UID verification failed'
  local policy
  policy=$(sudo -n -- /usr/bin/env LC_ALL=C /usr/bin/sudo -l -U "$RUNNER" 2>&1) || true
  [[ "$policy" != *
  [[ $(id -Gn "$RUNNER") == "$RUNNER" ]] || die 'Unexpected runner groups'
  [[ $(getent passwd "$RUNNER" | cut -d: -f7) == /usr/sbin/nologin ]] || die 'Unexpected runner shell'
  if sudo -n -u "$RUNNER" -- test -x /workspace; then die 'Runner can traverse workspace'; fi
  if sudo -n -u "$RUNNER" -- test -r /home/dev/.ssh/id_ed25519; then die 'Runner can read private SSH key'; fi
  if sudo -n -u "$RUNNER" -- test -r /home/dev/.config/gh/hosts.yml; then die 'Runner can read GitHub credentials'; fi
  if sudo -n -u "$RUNNER" -- test -r /proc/1/environ; then die 'Runner can read PID 1 environment'; fi
}
bootstrap() {
  require_controller
  if ! id "$RUNNER" >/dev/null 2>&1; then
    sudo -n useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$RUNNER"
  fi
  # dev owns the persistent volume; neither root nor dev needs other-user permissions.
  chmod 0700 /workspace
  if [[ -d /workspace/.state ]]; then chmod 0700 /workspace/.state; fi
  mkdir -p "$RESULTS"
  chmod 0700 /workspace/openclaw-ci "$RESULTS"
  check_isolation
  for tool in git gh python3 node setpriv timeout flock tar; do command -v "$tool" >/dev/null || die "Missing tool: $tool"; done
  echo 'CI bootstrap: PASS'
  echo "runner_uid=$(id -u "$RUNNER") workspace_mode=$(stat -c %a /workspace)"
}
run_ci() {
  local sha=$1
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die 'Provide an exact, lowercase 40-character commit SHA'
  require_controller
  check_isolation
  [[ -d "$RESULTS" ]] || die 'Run bootstrap first'
  exec 9>"$RESULTS/.lock"
  flock -n 9 || die 'Another CI run is active'
  stage=''; work=''; local result='' rc=1
  cleanup() {
    if [[ -n "$work" && "$work" =~ ^/var/tmp/openclaw-ci\.[[:alnum:]]{8}$ ]]; then sudo -n rm -rf -- "$work"; fi
    if [[ -n "$stage" && "$stage" =~ ^/workspace/openclaw-ci/\.fetch\.[[:alnum:]]{8}$ ]]; then rm -rf -- "$stage"; fi
  }
  # Keep staging paths available to the EXIT trap and clean explicitly on success.
  trap 'cleanup' EXIT
  result=$(mktemp -d "$RESULTS/run-$(date -u +%Y%m%dT%H%M%SZ)-$sha-XXXXXXXX")
  stage=$(mktemp -d /workspace/openclaw-ci/.fetch.XXXXXXXX)
  printf 'repo=%s\nbranch=%s\nsha=%s\nstate=pending\n' "$REPO" "$BRANCH" "$sha" > "$result/result.env"
  echo "CI SHA: $sha"
  echo "CI results: $result"
  git -C "$stage" init -q
  git -C "$stage" remote add origin "https://github.com/$REPO.git"
  git -C "$stage" -c credential.helper= -c 'credential.helper=!gh auth git-credential' fetch --no-tags --depth=1 origin "$sha"
  [[ $(git -C "$stage" rev-parse FETCH_HEAD) == "$sha" ]] || die 'Fetched SHA mismatch'
  git -C "$stage" archive --format=tar "$sha" > "$stage/source.tar"
  work=$(sudo -n mktemp -d /var/tmp/openclaw-ci.XXXXXXXX)
  sudo -n chgrp "$RUNNER" "$work"
  sudo -n chmod 0710 "$work"
  sudo -n install -d -m 0700 -o "$RUNNER" -g "$RUNNER" "$work/job" "$work/job/home" "$work/job/src"
  sudo -n install -m 0440 -o root -g "$RUNNER" "$stage/source.tar" "$work/source.tar"
  # The target source, pip and tests are all executed without sudo or controller credentials.
  if sudo -n timeout --kill-after=15s 900s setpriv --reuid="$(id -u "$RUNNER")" --regid="$(id -g "$RUNNER")" --clear-groups --no-new-privs /usr/bin/env -i PATH=/usr/bin:/bin HOME="$work/job/home" LANG=C.UTF-8 PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_INPUT=1 /bin/bash --noprofile --norc -c '
    set -Eeuo pipefail
    umask 077
    cd "$1/job/src"
    tar -xf "$1/source.tar" --no-same-owner --no-same-permissions
    echo "runner=$(id -un) uid=$(id -u)"
    test ! -x /workspace
    python3 --version
    node --version
    python3 -m venv "$1/job/venv"
    PY="$1/job/venv/bin/python"
    "$PY" -m pip install --no-cache-dir -r requirements-test.txt
    "$PY" -m pytest --version
    "$PY" -m compileall -q prorok tests
    node --check prorok_telegram/src/index.js
    "$PY" -m pytest -q \
      tests/test_prorok_evidence_recommendation.py \
      tests/test_prorok_evidence_recommendation_backend.py \
      tests/test_prorok_evidence_assessment_recommendation_link.py \
      tests/test_prorok_refresh_parser.py \
      tests/test_prorok_refresh_collector.py \
      tests/test_prorok_refresh_notifier.py \
      tests/test_prorok_refresh_freshness_checkpoint.py \
      tests/test_prorok_web_search_protocol.py \
      tests/test_prorok_refresh_schema_compat.py \
      tests/test_prorok_telegram_status_ui.py \
      tests/test_prorok_telegram_history_ui.py \
      tests/test_prorok_daily_status.py \
      tests/test_prorok_candidate_force.py \
      tests/test_prorok_temporal_gate.py
  ' ci-worker "$work" 2>&1 | tee "$result/run.log"; then rc=0; else rc=$?; fi
  local state=failure
  if [[ "$rc" == 0 ]]; then state=success; fi
  printf 'repo=%s\nbranch=%s\nsha=%s\nstate=%s\nexit_code=%s\nfinished_utc=%s\n' "$REPO" "$BRANCH" "$sha" "$state" "$rc" "$(date -u +%FT%TZ)" > "$result/result.env.tmp"
  mv "$result/result.env.tmp" "$result/result.env"
  echo "CI state: $state (exit=$rc)"
  cleanup
  trap - EXIT
  return "$rc"
}
case "${1:-}" in
  bootstrap) [[ $# == 1 ]] || die 'Usage: bootstrap'; bootstrap ;;
  run) [[ $# == 2 ]] || die 'Usage: run <commit SHA>'; run_ci "$2" ;;
  *) die 'Usage: workstation-ci.sh bootstrap | run <commit SHA>' ;;
esac
\n'* && "$policy" == "User $RUNNER is not allowed to run sudo on "*"." ]] || die 'Cannot establish that runner has no sudo policy'
  if sudo -n -u "$RUNNER" -- sudo -n /usr/bin/id -u >/dev/null 2>&1; then die 'Runner can execute sudo'; fi
  [[ $(id -Gn "$RUNNER") == "$RUNNER" ]] || die 'Unexpected runner groups'
  [[ $(getent passwd "$RUNNER" | cut -d: -f7) == /usr/sbin/nologin ]] || die 'Unexpected runner shell'
  if sudo -n -u "$RUNNER" -- test -x /workspace; then die 'Runner can traverse workspace'; fi
  if sudo -n -u "$RUNNER" -- test -r /home/dev/.ssh/id_ed25519; then die 'Runner can read private SSH key'; fi
  if sudo -n -u "$RUNNER" -- test -r /home/dev/.config/gh/hosts.yml; then die 'Runner can read GitHub credentials'; fi
  if sudo -n -u "$RUNNER" -- test -r /proc/1/environ; then die 'Runner can read PID 1 environment'; fi
}
bootstrap() {
  require_controller
  if ! id "$RUNNER" >/dev/null 2>&1; then
    sudo -n useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$RUNNER"
  fi
  # dev owns the persistent volume; neither root nor dev needs other-user permissions.
  chmod 0700 /workspace
  if [[ -d /workspace/.state ]]; then chmod 0700 /workspace/.state; fi
  mkdir -p "$RESULTS"
  chmod 0700 /workspace/openclaw-ci "$RESULTS"
  check_isolation
  for tool in git gh python3 node setpriv timeout flock tar; do command -v "$tool" >/dev/null || die "Missing tool: $tool"; done
  echo 'CI bootstrap: PASS'
  echo "runner_uid=$(id -u "$RUNNER") workspace_mode=$(stat -c %a /workspace)"
}
run_ci() {
  local sha=$1
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die 'Provide an exact, lowercase 40-character commit SHA'
  require_controller
  check_isolation
  [[ -d "$RESULTS" ]] || die 'Run bootstrap first'
  exec 9>"$RESULTS/.lock"
  flock -n 9 || die 'Another CI run is active'
  stage=''; work=''; local result='' rc=1
  cleanup() {
    if [[ -n "$work" && "$work" =~ ^/var/tmp/openclaw-ci\.[[:alnum:]]{8}$ ]]; then sudo -n rm -rf -- "$work"; fi
    if [[ -n "$stage" && "$stage" =~ ^/workspace/openclaw-ci/\.fetch\.[[:alnum:]]{8}$ ]]; then rm -rf -- "$stage"; fi
  }
  # Keep staging paths available to the EXIT trap and clean explicitly on success.
  trap 'cleanup' EXIT
  result=$(mktemp -d "$RESULTS/run-$(date -u +%Y%m%dT%H%M%SZ)-$sha-XXXXXXXX")
  stage=$(mktemp -d /workspace/openclaw-ci/.fetch.XXXXXXXX)
  printf 'repo=%s\nbranch=%s\nsha=%s\nstate=pending\n' "$REPO" "$BRANCH" "$sha" > "$result/result.env"
  echo "CI SHA: $sha"
  echo "CI results: $result"
  git -C "$stage" init -q
  git -C "$stage" remote add origin "https://github.com/$REPO.git"
  git -C "$stage" -c credential.helper= -c 'credential.helper=!gh auth git-credential' fetch --no-tags --depth=1 origin "$sha"
  [[ $(git -C "$stage" rev-parse FETCH_HEAD) == "$sha" ]] || die 'Fetched SHA mismatch'
  git -C "$stage" archive --format=tar "$sha" > "$stage/source.tar"
  work=$(sudo -n mktemp -d /var/tmp/openclaw-ci.XXXXXXXX)
  sudo -n chgrp "$RUNNER" "$work"
  sudo -n chmod 0710 "$work"
  sudo -n install -d -m 0700 -o "$RUNNER" -g "$RUNNER" "$work/job" "$work/job/home" "$work/job/src"
  sudo -n install -m 0440 -o root -g "$RUNNER" "$stage/source.tar" "$work/source.tar"
  # The target source, pip and tests are all executed without sudo or controller credentials.
  if sudo -n timeout --kill-after=15s 900s setpriv --reuid="$(id -u "$RUNNER")" --regid="$(id -g "$RUNNER")" --clear-groups --no-new-privs /usr/bin/env -i PATH=/usr/bin:/bin HOME="$work/job/home" LANG=C.UTF-8 PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_INPUT=1 /bin/bash --noprofile --norc -c '
    set -Eeuo pipefail
    umask 077
    cd "$1/job/src"
    tar -xf "$1/source.tar" --no-same-owner --no-same-permissions
    echo "runner=$(id -un) uid=$(id -u)"
    test ! -x /workspace
    python3 --version
    node --version
    python3 -m venv "$1/job/venv"
    PY="$1/job/venv/bin/python"
    "$PY" -m pip install --no-cache-dir -r requirements-test.txt
    "$PY" -m pytest --version
    "$PY" -m compileall -q prorok tests
    node --check prorok_telegram/src/index.js
    "$PY" -m pytest -q \
      tests/test_prorok_evidence_recommendation.py \
      tests/test_prorok_evidence_recommendation_backend.py \
      tests/test_prorok_evidence_assessment_recommendation_link.py \
      tests/test_prorok_refresh_parser.py \
      tests/test_prorok_refresh_collector.py \
      tests/test_prorok_refresh_notifier.py \
      tests/test_prorok_refresh_freshness_checkpoint.py \
      tests/test_prorok_web_search_protocol.py \
      tests/test_prorok_refresh_schema_compat.py \
      tests/test_prorok_telegram_status_ui.py \
      tests/test_prorok_telegram_history_ui.py \
      tests/test_prorok_daily_status.py \
      tests/test_prorok_candidate_force.py \
      tests/test_prorok_temporal_gate.py
  ' ci-worker "$work" 2>&1 | tee "$result/run.log"; then rc=0; else rc=$?; fi
  local state=failure
  if [[ "$rc" == 0 ]]; then state=success; fi
  printf 'repo=%s\nbranch=%s\nsha=%s\nstate=%s\nexit_code=%s\nfinished_utc=%s\n' "$REPO" "$BRANCH" "$sha" "$state" "$rc" "$(date -u +%FT%TZ)" > "$result/result.env.tmp"
  mv "$result/result.env.tmp" "$result/result.env"
  echo "CI state: $state (exit=$rc)"
  cleanup
  trap - EXIT
  return "$rc"
}
case "${1:-}" in
  bootstrap) [[ $# == 1 ]] || die 'Usage: bootstrap'; bootstrap ;;
  run) [[ $# == 2 ]] || die 'Usage: run <commit SHA>'; run_ci "$2" ;;
  *) die 'Usage: workstation-ci.sh bootstrap | run <commit SHA>' ;;
esac
