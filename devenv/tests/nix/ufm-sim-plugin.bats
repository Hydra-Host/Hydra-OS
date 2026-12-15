# modules/ufm-sim.nix in a copied tree with and without packages/plugins/ufm, evaluated alone against stub
# env/tasks/processes/knobMeta options: the public mirror ships the module but not the plugin.
setup() {
  cd "$BATS_TEST_DIRNAME/../../.."
  TREE="$(mktemp -d)"
  mkdir -p "$TREE/devenv/modules"
  cp devenv/modules/ufm-sim.nix devenv/modules/ports.nix devenv/modules/zones.nix devenv/modules/lib.nix "$TREE/devenv/modules/"
}

teardown() {
  rm -rf "$TREE"
}

with_plugin() {
  mkdir -p "$TREE/packages/plugins/ufm/test/stub-ufm"
  touch "$TREE/packages/plugins/ufm/test/stub-ufm/serve.ts"
}

eval_ufm() {
  nix eval --impure --raw --expr "
    let lib = import <nixpkgs/lib>;
        any = lib.mkOption { type = lib.types.lazyAttrsOf lib.types.anything; default = { }; };
        stub = {
          options = {
            env = lib.mkOption { type = lib.types.lazyAttrsOf lib.types.str; default = { }; };
            tasks = any;
            processes = any;
            knobMeta = any;
          };
          config.env.DEVENV_STATE = \"/state\";
        };
        config = (lib.evalModules {
          modules = [ $TREE/devenv/modules/ufm-sim.nix stub { ufmSim.enable = $1; } ];
          specialArgs = { pkgs = { openssl = \"/openssl\"; curl = \"/curl\"; }; };
        }).config;
    in $2"
}

@test "without the plugin, the knob off only states itself off and the knob is read-only" {
  run eval_ufm false 'builtins.toJSON {
    env = config.env;
    tasks = builtins.attrNames config.tasks;
    processes = builtins.attrNames config.processes;
    editable = config.knobMeta."ufmSim.enable".editable;
  }'
  [ "$status" -eq 0 ]
  [ "$output" = '{"editable":false,"env":{"DEVENV_STATE":"/state","UFM_SIM_ENABLED":"false"},"processes":[],"tasks":[]}' ]
}

@test "without the plugin, a Nix file that turns the knob on stops the eval with the reason" {
  run eval_ufm true 'config.env.UFM_SIM_ENABLED'
  [ "$status" -ne 0 ]
  [[ "$output" == *"this tree has no packages/plugins/ufm"* ]]
}

@test "with the plugin, the knob is writable and turning it on wires the sim" {
  with_plugin
  run eval_ufm true 'builtins.toJSON {
    enabled = config.env.UFM_SIM_ENABLED;
    tasks = builtins.attrNames config.tasks;
    processes = builtins.attrNames config.processes;
    editable = config.knobMeta."ufmSim.enable".editable;
  }'
  [ "$status" -eq 0 ]
  [ "$output" = '{"editable":true,"enabled":"true","processes":["ufm-sim"],"tasks":["ufm-sim:cert"]}' ]
}
