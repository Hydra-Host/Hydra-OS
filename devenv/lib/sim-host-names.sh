# shellcheck shell=bash
# shellcheck disable=SC2034 # read by the scripts that source this file
# Names the sim gives the resources it creates on the host, each with its pre-rebrand name: new
# resources take the new name and every cleanup removes both. apps/local-sim/scripts/local/host_names.py
# holds the same pairs for the engine.
SIM_SUDOERS_PREFIX=hydraos-sim
LEGACY_SIM_SUDOERS_PREFIX=brokkr-sim
SIM_BOOTPTAB_MARKER=hydraos-slot
LEGACY_SIM_BOOTPTAB_MARKER=brokkr-slot
