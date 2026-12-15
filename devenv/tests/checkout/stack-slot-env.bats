
setup() {
  cd "$BATS_TEST_DIRNAME/../../.."
  . devenv/lib/bats-helpers.bash
  . devenv/lib/checkout-stash.bash
  lock_checkout
}

teardown() {
  restore_checkout
}

@test "SIM_SLOT and LOCAL_STATE are exported" {
  run devenv eval env.SIM_SLOT
  [ "$status" -eq 0 ]
  [[ "$output" == *'"env.SIM_SLOT": "0"'* ]]
  run devenv eval env.LOCAL_STATE
  [ "$status" -eq 0 ]
  [[ "$output" == *'.local/share/local"'* ]]
}

@test "fleet env carries BRIDGE_ENDPOINT and HUB_ENDPOINT" {
  run devenv eval processes.fleet.process-compose.environment
  [ "$status" -eq 0 ]
  [[ "$output" == *BRIDGE_ENDPOINT* ]]
  [[ "$output" == *HUB_ENDPOINT* ]]
}

@test "hub-web env carries API_PROXY_TARGET" {
  run devenv eval processes.hub-web.process-compose.environment
  [ "$status" -eq 0 ]
  [[ "$output" == *API_PROXY_TARGET* ]]
}

@test "hub-web-admin env carries the staff URL of the hub for the SPA" {
  [ -d apps/admin-web ] || skip "apps/admin-web is absent from this tree"
  run devenv eval processes.hub-web-admin.process-compose.environment
  [ "$status" -eq 0 ]
  [[ "$output" == *'"VITE_STAFF_BASE_URL=http://staff.localhost:'* ]]
}

@test "spoke storage and agent paths derive from the slot" {
  run nix eval --impure --raw --expr \
    'let p = import ./devenv/modules/spoke-paths.nix; in builtins.toJSON (p.forSlot 2)'
  [ "$status" -eq 0 ]
  [ "$output" = '{"agent":"/opt/brokkr/agent-s2","storage":"/tmp/hydraos-dev-s2"}' ]
}

@test "slot 2 derives env values across the stack" {
  stash_file devenv.local.nix
  echo '{ stack.slot = 2; }' >devenv.local.nix
  run devenv eval env.SIM_SLOT
  [ "$status" -eq 0 ]
  [[ "$output" == *'"env.SIM_SLOT": "2"'* ]]
  run devenv eval env.LOCAL_STATE
  [[ "$output" == *'.local/share/local-s2"'* ]]
  run devenv eval processes.hub-web.process-compose.environment
  [[ "$output" == *'API_PROXY_TARGET=http://localhost:21100'* ]]
  run devenv eval processes.hub-api.process-compose.environment
  [[ "$output" == *'BETTER_AUTH_TRUSTED_ORIGINS=http://localhost:21003,http://localhost:21100'* ]]
  [[ "$output" == *'STAFF_BASE_URL=http://staff.localhost:21003'* ]]
  run devenv eval processes.fleet.process-compose.environment
  [[ "$output" == *'BRIDGE_ENDPOINT=http://127.0.0.1:21020'* ]]
  [[ "$output" == *'HUB_ENDPOINT=http://127.0.0.1:21100'* ]]
  [[ "$output" == *'BRIDGE_PERSISTENT_STORAGE=/tmp/hydraos-dev-s2'* ]]
  run devenv eval ports
  [[ "$output" == *'"base": 21100'* ]]
  [[ "$output" == *'"postgres": 21014'* ]]
}

@test "an https BASE_URL override turns the staff hostname off until a staff URL is set" {
  local https=(--option stackOverrides.hub.BASE_URL:string https://hub.example.test)
  run devenv "${https[@]}" eval processes.hub-api.process-compose.environment
  [ "$status" -eq 0 ]
  [[ "$output" == *'"BASE_URL=https://hub.example.test"'* ]]
  [[ "$output" == *'"STAFF_BASE_URL="'* ]]
  run devenv "${https[@]}" eval processes.hub-web.process-compose.environment
  [ "$status" -eq 0 ]
  [[ "$output" == *'"STAFF_BASE_URL="'* ]]

  run devenv "${https[@]}" --option stackOverrides.hub.STAFF_BASE_URL:string https://staff.example.test \
    eval processes.hub-api.process-compose.environment
  [ "$status" -eq 0 ]
  [[ "$output" == *'"STAFF_BASE_URL=https://staff.example.test"'* ]]
}

@test "the admin web follows the staff URL rule and override of the hub" {
  [ -d apps/admin-web ] || skip "apps/admin-web is absent from this tree"
  local https=(--option stackOverrides.hub.BASE_URL:string https://hub.example.test)
  run devenv "${https[@]}" eval processes.hub-web-admin.process-compose.environment
  [ "$status" -eq 0 ]
  [[ "$output" == *'"VITE_STAFF_BASE_URL="'* ]]

  run devenv "${https[@]}" --option stackOverrides.hub.STAFF_BASE_URL:string https://staff.example.test \
    eval processes.hub-web-admin.process-compose.environment
  [ "$status" -eq 0 ]
  [[ "$output" == *'"VITE_STAFF_BASE_URL=https://staff.example.test"'* ]]
}

@test "an http BASE_URL override keeps the staff hostname" {
  run devenv --option stackOverrides.hub.BASE_URL:string HTTP://hub.example.test:3000 \
    eval processes.hub-api.process-compose.environment
  [ "$status" -eq 0 ]
  [[ "$output" == *'"STAFF_BASE_URL=http://staff.localhost:'* ]]
}

@test "the zone at-rest key reaches hub-admin only, and the Redis credential key reaches hub-api" {
  run devenv eval processes.hub-admin.process-compose.environment
  [ "$status" -eq 0 ]
  [[ "$output" == *'"ZONE_BRIDGE_SETUP_ENABLED=true"'* ]]
  [[ "$output" == *'"ZONE_REDIS_CREDENTIAL_KEY='* ]]
  [[ "$output" == *'"ZONE_SECRETS_AT_REST_KEY='* ]]
  run devenv eval processes.hub-api.process-compose.environment
  [ "$status" -eq 0 ]
  [[ "$output" == *'"ZONE_BRIDGE_SETUP_ENABLED=true"'* ]]
  [[ "$output" == *'"ZONE_REDIS_CREDENTIAL_KEY='* ]]
  [[ "$output" != *'"ZONE_SECRETS_AT_REST_KEY='* ]]
  run devenv eval processes.hub-web.process-compose.environment
  [ "$status" -eq 0 ]
  [[ "$output" != *'"ZONE_SECRETS_AT_REST_KEY='* ]]
  run devenv eval processes.hub-web-admin.process-compose.environment
  [ "$status" -eq 0 ]
  [[ "$output" != *'"ZONE_SECRETS_AT_REST_KEY='* ]]
}

@test "emptying the Redis credential key turns the zone setup flag and both keys off everywhere" {
  stash_file devenv.local.nix
  echo '{ zoneCrypto.zoneRedisCredentialKey = ""; }' >devenv.local.nix
  for p in hub-api hub-admin hub-web hub-web-admin; do
    run devenv eval "processes.$p.process-compose.environment"
    [ "$status" -eq 0 ]
    [[ "$output" != *'"ZONE_BRIDGE_SETUP_ENABLED='* ]]
    [[ "$output" != *'"ZONE_REDIS_CREDENTIAL_KEY='* ]]
    [[ "$output" != *'"ZONE_SECRETS_AT_REST_KEY='* ]]
  done
}

@test "emptying the zone at-rest key turns the zone setup flag and both keys off everywhere" {
  stash_file devenv.local.nix
  echo '{ zoneCrypto.zoneSecretsAtRestKey = ""; }' >devenv.local.nix
  for p in hub-api hub-admin hub-web hub-web-admin; do
    run devenv eval "processes.$p.process-compose.environment"
    [ "$status" -eq 0 ]
    [[ "$output" != *'"ZONE_BRIDGE_SETUP_ENABLED='* ]]
    [[ "$output" != *'"ZONE_REDIS_CREDENTIAL_KEY='* ]]
    [[ "$output" != *'"ZONE_SECRETS_AT_REST_KEY='* ]]
  done
}
