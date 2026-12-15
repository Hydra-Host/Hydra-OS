# install.sh's explain_step_failure and the lab's restart runner each match devenv's strict-ports refusal with
# their own grep; this reads both patterns from source and holds them to the same lines.
setup() {
  cd "$BATS_TEST_DIRNAME/../.."
}

install_pattern() {
  grep -F "_esf_hit=\"\$(grep -E '" install.sh | cut -d"'" -f2
}

runner_pattern() {
  grep -F "grep -q 'Port " devenv/scripts/stack-restart-runner.sh | cut -d"'" -f2
}

matches() { # <grep mode flag> <pattern> <line>
  if printf '%s\n' "$3" | grep -q "$1" -- "$2"; then echo yes; else echo no; fi
}

@test "both scripts carry one port-in-use pattern" {
  [ "$(install_pattern | wc -l)" -eq 1 ]
  [ "$(runner_pattern | wc -l)" -eq 1 ]
}

@test "install.sh and the restart runner match the same devenv port refusals" {
  ire=$(install_pattern)
  rre=$(runner_pattern)
  for line in \
    'error: Error from custom function: Port 5432 is already in use (PID 840). Use --strict-ports=false to auto-allocate an available port.' \
    'error: Error from custom function: Port 6379 is already in use. Use --strict-ports=false to auto-allocate an available port.'; do
    [ "$(matches -E "$ire" "$line")" = yes ]
    [ "$(matches -G "$rre" "$line")" = yes ]
  done
}

@test "neither matches the preflight's own port refusal" {
  ire=$(install_pattern)
  rre=$(runner_pattern)
  line='✗ port 5432 (postgres, stack slot 0) is held by another program — PID 840'
  [ "$(matches -E "$ire" "$line")" = no ]
  [ "$(matches -G "$rre" "$line")" = no ]
}
