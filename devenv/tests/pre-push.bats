setup() {
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_PREFIX
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
  export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
  cd "$BATS_TEST_DIRNAME/../.."
  . devenv/lib/bats-helpers.bash
  ROOT="$PWD"
  BASH_BIN=$(command -v bash)
  FIXTURE="$BATS_TEST_TMPDIR/repo"
  export PNPM_LOG="$BATS_TEST_TMPDIR/pnpm.log"
  : >"$PNPM_LOG"
  export XDG_STATE_HOME="$BATS_TEST_TMPDIR/state"
  SLOTS="$XDG_STATE_HOME/hydraos/pre-push"
  mock_bin pnpm 'printf "%s\n" "${TURBO_SCM_BASE:+$TURBO_SCM_BASE }$*" >>"$PNPM_LOG"
case "$*" in "run --silent affected:plan"*) [ -n "${PLAN:-}" ] || exit 1; printf "%s\n" "$PLAN"; exit 0 ;; esac
exit "${PNPM_EXIT:-0}"'
  mkdir -p "$FIXTURE"
  git -C "$FIXTURE" init -q -b master
  commit_in_fixture base
  BASE_SHA=$(git -C "$FIXTURE" rev-parse HEAD)
  git -C "$FIXTURE" update-ref refs/remotes/origin/master "$BASE_SHA"
}

commit_in_fixture() { # <file>
  printf '%s\n' "$1" >"$FIXTURE/$1"
  git -C "$FIXTURE" add "$1"
  git -C "$FIXTURE" -c core.hooksPath=/dev/null commit -q --no-gpg-sign -m "$1"
}

mock_install() {
  mock_bin hydraos-pnpm-install 'printf "install %s\n" "$*" >>"$PNPM_LOG"'
}

pre_push_run() {
  run timeout "${RUN_LIMIT:-60}" "$BASH_BIN" -c 'cd "$1" && BROKKR_PRE_PUSH_NO_TTY="$4" "$2" "$3/devenv/scripts/hydraos-pre-push.sh"' \
    _ "$FIXTURE" "$BASH_BIN" "$ROOT" "${NO_TTY-1}"
}

log_line() { # <n>
  sed -n "$1p" "$PNPM_LOG"
}

hold_slot() { # <seconds>
  mkdir -p "$SLOTS"
  sleep "$1" &
  HOLDER=$!
  printf '%s\n' "$HOLDER" >"$SLOTS/slot-1"
  printf '%s\n' /some/worktree >"$SLOTS/slot-1.who"
}

@test "tests the changed packages and type-checks their consumers" {
  mock_install
  commit_in_fixture change
  PLAN="typecheck=3 test=1" pre_push_run
  [ "$status" -eq 0 ]
  [ "$(log_line 1)" = "install --frozen-lockfile" ]
  [ "$(log_line 2)" = "$BASE_SHA run --silent affected:plan --committed --with-typecheck --own-tests" ]
  [ "$(log_line 3)" = "$BASE_SHA test:affected --committed --with-typecheck --own-tests --ui stream" ]
  [[ "$output" == *"3 type checks and 1 test suites"* ]]
  [[ "$output" == *"HYDRAOS_PRE_PUSH_TESTS=dependents"* ]]
}

@test "tests the consumers too when HYDRAOS_PRE_PUSH_TESTS is dependents" {
  mock_install
  commit_in_fixture change
  PLAN="typecheck=3 test=3" HYDRAOS_PRE_PUSH_TESTS=dependents pre_push_run
  [ "$status" -eq 0 ]
  [ "$(log_line 2)" = "$BASE_SHA run --silent affected:plan --committed --with-typecheck" ]
  [ "$(log_line 3)" = "$BASE_SHA test:affected --committed --with-typecheck --ui stream" ]
  [[ "$output" != *"changed packages only"* ]]
}

@test "rejects a test scope that is not own or dependents" {
  mock_install
  commit_in_fixture change
  HYDRAOS_PRE_PUSH_TESTS=all pre_push_run
  [ "$status" -eq 1 ]
  [[ "$output" == *"HYDRAOS_PRE_PUSH_TESTS must be own or dependents"* ]]
  [ ! -s "$PNPM_LOG" ]
}

@test "keeps the selection of a checkout that has no plan script" {
  mock_install
  commit_in_fixture change
  pre_push_run
  [ "$status" -eq 0 ]
  [ "$(log_line 3)" = "$BASE_SHA test:affected --committed --with-typecheck --ui stream" ]
}

@test "keeps the old selection when the plan is not two counts" {
  mock_install
  commit_in_fixture change
  for plan in "typecheck=1" "typecheck=x test=1" "typecheck=1 test=1 lint=2" "Using the full graph."; do
    : >"$PNPM_LOG"
    PLAN="$plan" pre_push_run
    [ "$status" -eq 0 ]
    [ "$(log_line 3)" = "$BASE_SHA test:affected --committed --with-typecheck --ui stream" ] || {
      echo "plan '$plan': got '$(log_line 3)'"
      return 1
    }
  done
}

@test "an empty plan runs no turbo and waits for no slot" {
  mock_install
  commit_in_fixture change
  hold_slot 30
  PLAN="typecheck=0 test=0" HYDRAOS_PRE_PUSH_WAIT=20 pre_push_run
  kill "$HOLDER" 2>/dev/null
  [ "$status" -eq 0 ]
  [[ "$output" == *"nothing to type-check or test"* ]]
  [[ "$output" != *"waited"* ]]
  [ "$(wc -l <"$PNPM_LOG")" -eq 2 ]
}

@test "uses the merge-base when origin/master moved ahead" {
  mock_install
  side=$(git -C "$FIXTURE" commit-tree --no-gpg-sign "$BASE_SHA^{tree}" -p "$BASE_SHA" -m side)
  git -C "$FIXTURE" update-ref refs/remotes/origin/master "$side"
  commit_in_fixture change
  PLAN="typecheck=1 test=1" pre_push_run
  [ "$status" -eq 0 ]
  [ "$(log_line 3)" = "$BASE_SHA test:affected --committed --with-typecheck --own-tests --ui stream" ]
  [[ "$(cat "$PNPM_LOG")" != *"$side"* ]]
}

@test "checks the full graph without an origin/master merge-base" {
  mock_install
  git -C "$FIXTURE" update-ref -d refs/remotes/origin/master
  commit_in_fixture change
  pre_push_run
  [ "$status" -eq 0 ]
  [[ "$output" == *"no merge-base with origin/master"* ]]
  [ "$(log_line 2)" = "turbo run typecheck test --ui stream" ]
}

@test "fails the push when turbo fails and frees the slot" {
  mock_install
  commit_in_fixture change
  PLAN="typecheck=1 test=1" PNPM_EXIT=1 pre_push_run
  [ "$status" -eq 1 ]
  [[ "$(log_line 3)" == "$BASE_SHA test:affected "* ]]
  [ -z "$(ls "$SLOTS")" ]
}

@test "falls back to pnpm install without hydraos-pnpm-install" {
  mock_bin git "exec $(command -v git) \"\$@\""
  commit_in_fixture change
  PATH="$BATS_TEST_TMPDIR/mock-bin:$(dirname "$BASH_BIN"):$(dirname "$(command -v timeout)")" PLAN="typecheck=1 test=1" pre_push_run
  [ "$status" -eq 0 ]
  [ "$(log_line 1)" = "install --frozen-lockfile" ]
  [ "$(log_line 3)" = "$BASE_SHA test:affected --committed --with-typecheck --own-tests --ui stream" ]
}

mock_host() { # <cores> <memory-gb>
  mock_bin nproc "echo $1"
  mock_bin sysctl "echo $(($2 * 1073741824))"
  mock_bin pnpm 'case "$*" in "run --silent affected:plan"*) [ -n "${PLAN:-}" ] || exit 1; printf "%s\n" "$PLAN"; exit 0 ;; esac
printf "%s %s\n" "$TURBO_CONCURRENCY" "$VITEST_MAX_WORKERS" >>"$PNPM_LOG"'
}

@test "shares the cores between the test suites, and twice the cores when all suites start at once" {
  mock_install
  commit_in_fixture change
  while read -r cores mem tests expected; do
    : >"$PNPM_LOG"
    mock_host "$cores" "$mem"
    PLAN="typecheck=9 test=$tests" pre_push_run
    [ "$status" -eq 0 ]
    [ "$(log_line 2)" = "$expected" ] || {
      echo "$cores cores, $mem GB, $tests suites: got '$(log_line 2)', want '$expected'"
      return 1
    }
  done <<'HOSTS'
4 8 1 1 2
8 16 1 2 4
8 16 4 2 4
10 32 1 2 5
10 32 4 2 5
14 48 1 3 7
14 48 2 3 7
14 48 3 3 7
14 48 9 3 4
18 48 0 4 4
18 48 1 4 9
18 48 2 4 9
18 48 3 4 9
18 48 4 4 9
18 48 5 4 4
18 48 9 4 4
32 64 1 8 16
32 64 2 8 16
32 64 4 8 16
32 64 8 8 8
32 64 9 8 4
64 32 9 4 16
HOSTS
}

@test "a suite with no type check beside it gets all the cores, up to 16" {
  mock_install
  commit_in_fixture change
  while read -r cores mem tests expected; do
    : >"$PNPM_LOG"
    mock_host "$cores" "$mem"
    PLAN="typecheck=0 test=$tests" pre_push_run
    [ "$status" -eq 0 ]
    [ "$(log_line 2)" = "$expected" ] || {
      echo "$cores cores, $mem GB, $tests suites: got '$(log_line 2)', want '$expected'"
      return 1
    }
  done <<'HOSTS'
4 8 1 1 4
10 32 1 2 10
18 48 1 4 16
18 48 2 4 9
18 48 4 4 9
18 48 9 4 4
HOSTS
}

@test "a branch that has no plan script keeps half of the cores for its suite" {
  mock_install
  commit_in_fixture change
  mock_host 18 48
  pre_push_run
  [ "$status" -eq 0 ]
  [ "$(log_line 2)" = "4 9" ]
}

@test "sizes for the task limit on the full graph" {
  mock_install
  git -C "$FIXTURE" update-ref -d refs/remotes/origin/master
  commit_in_fixture change
  mock_host 18 48
  pre_push_run
  [ "$status" -eq 0 ]
  [ "$(log_line 2)" = "4 4" ]
}

@test "says so when the changed packages have no test suite" {
  mock_install
  commit_in_fixture change
  PLAN="typecheck=95 test=0" pre_push_run
  [ "$status" -eq 0 ]
  [[ "$output" == *"this push runs no test"* ]]
  [ "$(log_line 3)" = "$BASE_SHA test:affected --committed --with-typecheck --own-tests --ui stream" ]
}

@test "two slots get half of the cores each" {
  mock_install
  commit_in_fixture change
  mock_host 18 48
  PLAN="typecheck=1 test=1" HYDRAOS_PRE_PUSH_SLOTS=2 pre_push_run
  [ "$status" -eq 0 ]
  [ "$(log_line 2)" = "2 4" ]
}

@test "assumes four cores when the core count is unknown" {
  mock_install
  commit_in_fixture change
  mock_host 0 64
  mock_bin nproc 'exit 1'
  mock_bin getconf 'exit 1'
  PLAN="typecheck=1 test=1" pre_push_run
  [ "$status" -eq 0 ]
  [ "$(log_line 2)" = "2 2" ]
}

@test "keeps the limits that the environment sets" {
  mock_install
  commit_in_fixture change
  mock_host 18 48
  PLAN="typecheck=1 test=1" TURBO_CONCURRENCY=10 VITEST_MAX_WORKERS=18 pre_push_run
  [ "$status" -eq 0 ]
  [ "$(log_line 2)" = "10 18" ]
  [[ "$output" == *"10 tasks at once, 18 test workers each"* ]]
}

@test "rejects a test worker count that is not a positive integer" {
  mock_install
  commit_in_fixture change
  mock_host 18 48
  VITEST_MAX_WORKERS=50% pre_push_run
  [ "$status" -eq 1 ]
  [[ "$output" == *"VITEST_MAX_WORKERS must be a positive integer"* ]]
  [ ! -s "$PNPM_LOG" ]
}

@test "rejects a slot count that is not an integer" {
  mock_install
  commit_in_fixture change
  HYDRAOS_PRE_PUSH_SLOTS=two pre_push_run
  [ "$status" -eq 1 ]
  [[ "$output" == *"HYDRAOS_PRE_PUSH_SLOTS must be an integer"* ]]
  [ ! -s "$PNPM_LOG" ]
}

@test "waits for the push that holds the slot, then runs" {
  mock_install
  commit_in_fixture change
  hold_slot 3
  PLAN="typecheck=1 test=1" pre_push_run
  [ "$status" -eq 0 ]
  [[ "$output" == *"waited 0s for another push to finish its checks (in /some/worktree"* ]]
  [[ "$(log_line 3)" == "$BASE_SHA test:affected "* ]]
  [ ! -e "$SLOTS/slot-1" ]
}

@test "takes the slot of a push that died" {
  mock_install
  commit_in_fixture change
  mkdir -p "$SLOTS"
  printf '999999\n' >"$SLOTS/slot-1"
  PLAN="typecheck=1 test=1" pre_push_run
  [ "$status" -eq 0 ]
  [[ "$output" != *"waited"* ]]
  [[ "$(log_line 3)" == "$BASE_SHA test:affected "* ]]
}

@test "takes the slot of a push that has held it for more than 30 minutes" {
  mock_install
  commit_in_fixture change
  hold_slot 30
  touch -t 202001010000 "$SLOTS/slot-1"
  PLAN="typecheck=1 test=1" HYDRAOS_PRE_PUSH_WAIT=20 pre_push_run
  kill "$HOLDER" 2>/dev/null
  [ "$status" -eq 0 ]
  [[ "$output" != *"waited"* ]]
  [[ "$(log_line 3)" == "$BASE_SHA test:affected "* ]]
}

@test "runs beside the other push after the wait limit and leaves its slot" {
  mock_install
  commit_in_fixture change
  hold_slot 30
  PLAN="typecheck=1 test=1" HYDRAOS_PRE_PUSH_WAIT=2 pre_push_run
  held=$(cat "$SLOTS/slot-1")
  kill "$HOLDER" 2>/dev/null
  [ "$status" -eq 0 ]
  [[ "$output" == *"no free slot after 2s"* ]]
  [[ "$(log_line 3)" == "$BASE_SHA test:affected "* ]]
  [ "$held" = "$HOLDER" ]
}

@test "a push with no terminal waits 120 s for the slot by default" {
  mock_install
  commit_in_fixture change
  hold_slot 30
  RUN_LIMIT=4 PLAN="typecheck=1 test=1" pre_push_run
  kill "$HOLDER" 2>/dev/null
  [ "$status" -eq 124 ]
  [[ "$output" == *"waited 0s for another push"*"runs beside it after 120s."* ]]
}

@test "a push with a terminal waits 120 s for the slot by default" {
  mock_install
  commit_in_fixture change
  hold_slot 30
  RUN_LIMIT=4 NO_TTY="" HYDRAOS_PRE_PUSH_TTY="$BATS_TEST_TMPDIR/tty" PLAN="typecheck=1 test=1" pre_push_run
  kill "$HOLDER" 2>/dev/null
  [ "$status" -eq 124 ]
  [ -z "$output" ]
  grep -q "waited 0s for another push.*runs beside it after 120s\." "$BATS_TEST_TMPDIR/tty"
}

@test "HYDRAOS_PRE_PUSH_WAIT sets the wait of a push with no terminal" {
  mock_install
  commit_in_fixture change
  hold_slot 30
  RUN_LIMIT=4 HYDRAOS_PRE_PUSH_WAIT=700 PLAN="typecheck=1 test=1" pre_push_run
  kill "$HOLDER" 2>/dev/null
  [ "$status" -eq 124 ]
  [[ "$output" == *"runs beside it after 700s."* ]]
}

@test "HYDRAOS_PRE_PUSH_SLOTS=0 runs without the queue" {
  mock_install
  commit_in_fixture change
  hold_slot 30
  PLAN="typecheck=1 test=1" HYDRAOS_PRE_PUSH_SLOTS=0 HYDRAOS_PRE_PUSH_WAIT=20 pre_push_run
  kill "$HOLDER" 2>/dev/null
  [ "$status" -eq 0 ]
  [[ "$output" != *"waited"* ]]
  [[ "$(log_line 3)" == "$BASE_SHA test:affected "* ]]
}

@test "the slot does not follow TMPDIR" {
  mock_install
  commit_in_fixture change
  hold_slot 3
  TMPDIR="$BATS_TEST_TMPDIR/other-tmp" PLAN="typecheck=1 test=1" pre_push_run
  [ "$status" -eq 0 ]
  [[ "$output" == *"waited 0s"* ]]
}
