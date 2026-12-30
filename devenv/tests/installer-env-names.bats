# Each installer option reads its HYDRAOS_ name first and its BROKKR_ name as the fallback; a run that reads a
# BROKKR_ name prints one line naming it. parse_args runs in a sourced install.sh, so nothing is installed.
setup() {
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX
  cd "$BATS_TEST_DIRNAME/../.."
  . devenv/lib/bats-helpers.bash
}

# suffix, the variable parse_args fills, and a value the option accepts
OPTIONS='REPO_URL REPO_URL https://example.test/r.git
REPO_REF REPO_REF v1
SSH_KEY SSH_KEY /tmp/key
DIR TARGET_DIR /tmp/dir
NO_UP NO_UP 1
YES ASSUME_YES 1
DOCKER_WAIT DOCKER_WAIT 7
STOP_AFTER STOP_AFTER clone
PROGRESS_INTERVAL PROGRESS_INTERVAL 9
LOG LOG_FILE /tmp/x.log
NO_LOG NO_LOG 1
LOG_KEEP LOG_KEEP 4'

NOTICE='    old option names still work, but use the HYDRAOS_ name of each:'

# parsed <env...> — the old-name notice of the run, if any, then one "VAR=value" line per option
parsed() {
  env -i PATH="$PATH" HOME="$BATS_TEST_TMPDIR" HYDRAOS_INSTALL_LIB=1 "$@" sh -c '
    . ./install.sh
    parse_args
    note_old_env_names
    printf "REPO_URL=%s\nREPO_REF=%s\nSSH_KEY=%s\nTARGET_DIR=%s\nNO_UP=%s\nASSUME_YES=%s\n" \
      "$REPO_URL" "$REPO_REF" "$SSH_KEY" "$TARGET_DIR" "$NO_UP" "$ASSUME_YES"
    printf "DOCKER_WAIT=%s\nSTOP_AFTER=%s\nPROGRESS_INTERVAL=%s\nLOG_FILE=%s\nNO_LOG=%s\nLOG_KEEP=%s\n" \
      "$DOCKER_WAIT" "$STOP_AFTER" "$PROGRESS_INTERVAL" "$LOG_FILE" "$NO_LOG" "$LOG_KEEP"
  '
}

# parsed_with_flags <flags> <env...> — the notice and TARGET_DIR after parse_args reads <flags> on top of <env>
parsed_with_flags() {
  _flags=$1
  shift
  # shellcheck disable=SC2086
  env -i PATH="$PATH" HOME="$BATS_TEST_TMPDIR" HYDRAOS_INSTALL_LIB=1 "$@" sh -c '
    . ./install.sh
    parse_args "$@"
    note_old_env_names
    printf "TARGET_DIR=%s\n" "$TARGET_DIR"
  ' sh $_flags
}

@test "each option reads its HYDRAOS_ name" {
  while read -r suffix var value; do
    run parsed "HYDRAOS_$suffix=$value"
    [ "$status" -eq 0 ] || { echo "HYDRAOS_$suffix: $output"; false; }
    [[ "$output" == *"$var=$value"* ]] || { echo "HYDRAOS_$suffix did not set $var: $output"; false; }
    [[ "$output" != *"$NOTICE"* ]] || { echo "HYDRAOS_$suffix printed a notice"; false; }
  done <<<"$OPTIONS"
}

@test "each option falls back to its BROKKR_ name, with a notice naming it" {
  while read -r suffix var value; do
    run parsed "BROKKR_$suffix=$value"
    [ "$status" -eq 0 ] || { echo "BROKKR_$suffix: $output"; false; }
    [[ "$output" == *"$var=$value"* ]] || { echo "BROKKR_$suffix did not set $var: $output"; false; }
    [ "${lines[0]}" = "$NOTICE BROKKR_$suffix" ] || { echo "BROKKR_$suffix notice: ${lines[0]}"; false; }
  done <<<"$OPTIONS"
}

@test "each HYDRAOS_ name wins over its BROKKR_ name, without a notice" {
  while read -r suffix var value; do
    run parsed "HYDRAOS_$suffix=$value" "BROKKR_$suffix=other"
    [ "$status" -eq 0 ] || { echo "$suffix: $output"; false; }
    [[ "$output" == *"$var=$value"* ]] || { echo "HYDRAOS_$suffix lost to BROKKR_$suffix: $output"; false; }
    [[ "$output" != *"$NOTICE"* ]] || { echo "$suffix printed a notice"; false; }
  done <<<"$OPTIONS"
}

@test "one notice line names every BROKKR_ option the run read" {
  run parsed BROKKR_DIR=/tmp/a BROKKR_LOG=/tmp/b.log HYDRAOS_YES=1 BROKKR_VERBOSE=1
  [ "$status" -eq 0 ]
  [ "${lines[0]}" = "$NOTICE BROKKR_DIR BROKKR_LOG BROKKR_VERBOSE" ]
}

@test "VERBOSE streams every devenv line under either name or both" {
  mock_bin devenv 'echo "plain devenv line"'
  stream() {
    env -i PATH="$PATH" HYDRAOS_INSTALL_LIB=1 "$@" sh -c '
      . ./install.sh; parse_args; TARGET_DIR=.; PHASE_DIR='"$BATS_TEST_TMPDIR"'; devenv_stream true
    '
  }
  [[ "$(stream HYDRAOS_VERBOSE=1)" == *"plain devenv line"* ]]
  [[ "$(stream BROKKR_VERBOSE=1)" == *"plain devenv line"* ]]
  [[ "$(stream HYDRAOS_VERBOSE=1 BROKKR_VERBOSE=1)" == *"plain devenv line"* ]]
  [[ "$(stream)" != *"plain devenv line"* ]]
}

@test "INSTALL_LIB sources the file without running main under either name, the HYDRAOS_ name first" {
  for env in HYDRAOS_INSTALL_LIB=1 BROKKR_INSTALL_LIB=1 "HYDRAOS_INSTALL_LIB=1 BROKKR_INSTALL_LIB=0"; do
    # shellcheck disable=SC2086
    run env -i PATH="$PATH" $env sh -c '. ./install.sh; echo SOURCED_OK'
    [ "$status" -eq 0 ] || { echo "$env: $output"; false; }
    [ "$output" = "SOURCED_OK" ] || { echo "$env ran main: $output"; false; }
  done
}

@test "a bad numeric option names the variable the user set" {
  for suffix in PROGRESS_INTERVAL LOG_KEEP; do
    for prefix in HYDRAOS BROKKR; do
      run parsed "${prefix}_$suffix=soon"
      [ "$status" -ne 0 ] || { echo "${prefix}_$suffix=soon was accepted"; false; }
      [[ "$output" == *"${prefix}_$suffix must be a whole number"* ]] || { echo "${prefix}_$suffix: $output"; false; }
    done
  done
}

@test "the notice prints even when argument parsing fails" {
  for args in "--stop-after nowhere" "--repo" "--bogus"; do
    # shellcheck disable=SC2086
    run env -i PATH="$PATH" HOME="$BATS_TEST_TMPDIR" HYDRAOS_INSTALL_LIB=1 BROKKR_DIR=/tmp/a \
      sh -c '. ./install.sh; parse_args "$@"' sh $args
    [ "$status" -ne 0 ] || { echo "$args was accepted"; false; }
    [ "${lines[0]}" = "$NOTICE BROKKR_DIR" ] || { echo "$args: $output"; false; }
  done
}

@test "the notice prints once when a later failure follows it" {
  run env -i PATH="$PATH" HOME="$BATS_TEST_TMPDIR" HYDRAOS_INSTALL_LIB=1 BROKKR_DIR=/tmp/a \
    sh -c '. ./install.sh; parse_args; note_old_env_names; die "later failure"'
  [ "$status" -ne 0 ]
  [ "$(grep -c 'old option names' <<<"$output")" -eq 1 ]
}

@test "a flag that overrides a BROKKR_ value leaves that name out of the notice" {
  run parsed_with_flags "--dir /tmp/flag --yes" BROKKR_DIR=/tmp/a BROKKR_YES=1 BROKKR_LOG=/tmp/b.log
  [ "$status" -eq 0 ]
  [ "${lines[0]}" = "$NOTICE BROKKR_LOG" ]
  [[ "$output" == *"TARGET_DIR=/tmp/flag"* ]]

  run parsed_with_flags "--repo https://example.test/f.git" BROKKR_REPO_URL=https://example.test/r.git
  [ "$status" -eq 0 ]
  [[ "$output" != *"$NOTICE"* ]]
}
