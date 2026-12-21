import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '..', '..', '..', 'boot', 'initrd-live', 'scripts', 'configure_networking_override');

const NIC_MAC = '80:61:5f:15:49:65';
const PEER_MAC = '80:61:5f:15:49:66';
const NETDEVWAIT = 5;
const IP_VALUE = '10.0.0.5::10.0.0.1:255.255.255.0:host:enp5s0:none:10.0.0.2:';

function ipValueOn(device: string): string {
  return IP_VALUE.replace(':enp5s0:', `:${device}:`);
}

// Emulates the kernel: a rename onto an existing name or one of the NIC's altnames fails.
const IP_STUB = `#!/bin/sh
echo "$*" >> "$BROKKR_TEST_ROOT/ip.log"
net="$BROKKR_TEST_ROOT/sys/class/net"
case "$1 $2" in
"link set")
  [ "$4" = name ] || exit 0
  if [ -e "$net/$5" ] || grep -qx "$5" "$net/$3/altnames" 2>/dev/null; then
    echo "ip: SIOCSIFNAME: File exists" >&2
    exit 2
  fi
  mv "$net/$3" "$net/$5"
  ;;
"link add")
  shift 2
  dev=$1
  while [ $# -gt 0 ]; do
    [ "$1" = name ] && dev=$2
    shift
  done
  mkdir -p "$net/$dev"
  echo up > "$net/$dev/operstate"
  ;;
esac
exit 0
`;

const IPCONFIG_STUB = `#!/bin/sh
echo "$*" >> "$BROKKR_TEST_ROOT/ipconfig.log"
dev=$(echo "$4" | cut -d: -f6)
echo "DEVICE=$dev" > "$BROKKR_TEST_ROOT/run/net-$dev.conf"
`;

// settle applies every rename udev still has pending
const UDEVADM_STUB = `#!/bin/sh
echo "$*" >> "$BROKKR_TEST_ROOT/udevadm.log"
[ "$1" = settle ] || exit 0
net="$BROKKR_TEST_ROOT/sys/class/net"
for d in "$net"/*; do
  [ -f "$d/udev_name" ] || continue
  new=$(cat "$d/udev_name")
  rm "$d/udev_name"
  echo 4 > "$d/name_assign_type"
  mv "$d" "$net/$new"
done
`;

const NOOP_STUB = '#!/bin/sh\nexit 0\n';

const HARNESS = `
log_begin_msg() { echo "$*" >> "$BROKKR_TEST_ROOT/console.log"; }
log_end_msg() { :; }
log_failure_msg() { echo "FAILURE $*" >> "$BROKKR_TEST_ROOT/console.log"; }
_handle_device_vs_ip() { :; }
wait_for_udev() { :; }
sleep() { command sleep 0.01; }
run_dhclient() { :; }
netinfo_to_resolv_conf() { :; }
netinfo_to_netplan() { :; }
configure_networking() { . "$BROKKR_TEST_ROOT/configure_networking_override"; }
configure_networking
echo "DEVICE=$DEVICE DEVICE6=$DEVICE6" > "$BROKKR_TEST_ROOT/result"
`;

interface Nic {
  name: string;
  mac: string;
  altnames?: string[];
  /** the name udev has yet to give a NIC that still has its kernel name */
  udevName?: string;
}

interface Run {
  ipCalls: string[];
  ipconfigCalls: string[];
  udevadmCalls: string[];
  console: string;
  result: string;
  ifnameMap: string[];
  netdevs: (name: string) => boolean;
  runConf: (name: string) => boolean;
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'configure-networking-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function readLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
}

function stub(bin: string, name: string, body: string): void {
  writeFileSync(join(bin, name), body);
  chmodSync(join(bin, name), 0o755);
}

function boot(cmdline: string, nics: Nic[]): Run {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(join(root, 'proc'));
  mkdirSync(join(root, 'run'));
  writeFileSync(join(root, 'proc', 'cmdline'), `${cmdline}\n`);
  for (const nic of nics) {
    const dir = join(root, 'sys', 'class', 'net', nic.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'device'), '');
    writeFileSync(join(dir, 'address'), `${nic.mac}\n`);
    writeFileSync(join(dir, 'altnames'), (nic.altnames ?? []).map((name) => `${name}\n`).join(''));
    writeFileSync(join(dir, 'name_assign_type'), nic.udevName ? '1\n' : '4\n');
    if (nic.udevName) writeFileSync(join(dir, 'udev_name'), nic.udevName);
  }
  stub(bin, 'ip', IP_STUB);
  stub(bin, 'ipconfig', IPCONFIG_STUB);
  stub(bin, 'udevadm', UDEVADM_STUB);
  // never reach the host's modules or processes
  for (const name of ['modprobe', 'pkill', 'chzdev']) stub(bin, name, NOOP_STUB);

  const rooted = readFileSync(SCRIPT, 'utf8')
    .replaceAll('/sys/class/net', '${BROKKR_TEST_ROOT}/sys/class/net')
    .replaceAll('/proc/cmdline', '${BROKKR_TEST_ROOT}/proc/cmdline')
    .replaceAll('/run/', '${BROKKR_TEST_ROOT}/run/')
    .replaceAll('/etc/resolv.conf', '${BROKKR_TEST_ROOT}/resolv.conf')
    .replace('netdevwait=300', `netdevwait=${NETDEVWAIT}`);
  writeFileSync(join(root, 'configure_networking_override'), rooted);
  writeFileSync(join(root, 'harness.sh'), HARNESS);

  const ipValue = cmdline.split(' ').find((token) => token.startsWith('ip='));
  const proc = spawnSync('sh', [join(root, 'harness.sh')], {
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      BROKKR_TEST_ROOT: root,
      IP: ipValue ? ipValue.slice('ip='.length) : '',
    },
    encoding: 'utf8',
    timeout: 10_000,
  });
  expect(proc.error).toBeUndefined();
  expect(proc.status).toBe(0);

  return {
    ipCalls: readLines(join(root, 'ip.log')),
    ipconfigCalls: readLines(join(root, 'ipconfig.log')),
    udevadmCalls: readLines(join(root, 'udevadm.log')),
    console: existsSync(join(root, 'console.log')) ? readFileSync(join(root, 'console.log'), 'utf8') : '',
    result: readFileSync(join(root, 'result'), 'utf8').trim(),
    ifnameMap: readLines(join(root, 'run', 'brokkr-ifnames')),
    netdevs: (name) => existsSync(join(root, 'sys', 'class', 'net', name)),
    runConf: (name) => existsSync(join(root, 'run', `net-${name}.conf`)),
  };
}

function renames(run: Run): string[] {
  return run.ipCalls.filter((call) => / name /.test(call) && call.startsWith('link set'));
}

describe('configure_networking_override NIC naming', () => {
  it('keeps the udev name when the Hydra OS name is one of its altnames', () => {
    const run = boot(`ifname=enp5s0:${NIC_MAC} ifname=eno1:${PEER_MAC} ip=${IP_VALUE}`, [
      { name: 'ens2', mac: NIC_MAC, altnames: ['enp5s0'] },
      { name: 'eno1', mac: PEER_MAC },
    ]);

    expect(renames(run)).toEqual([]);
    expect(run.ipCalls).not.toContain('link set ens2 down');
    expect(run.console).toContain(`enp5s0 (${NIC_MAC}) is ens2`);
    expect(run.console).toContain(`Interface enp5s0 is ens2, ready (MAC ${NIC_MAC})`);
    expect(run.console).not.toContain('FAILURE');
    expect(run.result).toBe('DEVICE=ens2 DEVICE6=ens2');
    expect(run.ipconfigCalls).toEqual([`-t 2 -d ${ipValueOn('ens2')}`]);
    expect(run.runConf('ens2')).toBe(true);
    expect(run.ifnameMap).toContain('enp5s0 ens2');
  });

  it('keeps the udev name when the Hydra OS name is free', () => {
    const run = boot(`ifname=enp5s0:${NIC_MAC} ip=${IP_VALUE}`, [{ name: 'eth0', mac: NIC_MAC }]);

    expect(renames(run)).toEqual([]);
    expect(run.netdevs('eth0')).toBe(true);
    expect(run.result).toBe('DEVICE=eth0 DEVICE6=eth0');
    expect(run.ipconfigCalls).toEqual([`-t 2 -d ${ipValueOn('eth0')}`]);
  });

  it('keeps the udev name when another netdev holds the Hydra OS name', () => {
    const run = boot(`ifname=enp5s0:${NIC_MAC} ip=${IP_VALUE}`, [
      { name: 'ens2', mac: NIC_MAC },
      { name: 'enp5s0', mac: PEER_MAC },
    ]);

    expect(renames(run)).toEqual([]);
    expect(run.console).not.toContain('FAILURE');
    expect(run.result).toBe('DEVICE=ens2 DEVICE6=ens2');
    expect(run.ipconfigCalls).toEqual([`-t 2 -d ${ipValueOn('ens2')}`]);
  });

  it('waits for udev to name a NIC that still has its kernel name', () => {
    const run = boot(`ifname=enp5s0:${NIC_MAC} ip=${IP_VALUE}`, [{ name: 'eth0', mac: NIC_MAC, udevName: 'ens2' }]);

    expect(run.udevadmCalls).toContain('settle --timeout=10');
    expect(renames(run)).toEqual([]);
    expect(run.netdevs('ens2')).toBe(true);
    expect(run.result).toBe('DEVICE=ens2 DEVICE6=ens2');
    expect(run.ipconfigCalls).toEqual([`-t 2 -d ${ipValueOn('ens2')}`]);
  });

  it('leaves a NIC that already has the Hydra OS name untouched', () => {
    const run = boot(`ifname=enp5s0:${NIC_MAC} ip=${IP_VALUE}`, [{ name: 'enp5s0', mac: NIC_MAC }]);

    expect(run.ipCalls).toEqual([]);
    expect(run.result).toBe('DEVICE=enp5s0 DEVICE6=enp5s0');
    expect(run.ipconfigCalls).toEqual([`-t 2 -d ${IP_VALUE}`]);
  });

  it('waits on the name alone when no ifname maps the ip= device', () => {
    const run = boot(`ip=${IP_VALUE}`, [{ name: 'enp5s0', mac: NIC_MAC }]);

    expect(run.ipCalls).toEqual([]);
    expect(run.console).toContain(`Waiting up to ${NETDEVWAIT} secs for enp5s0`);
    expect(run.result).toBe('DEVICE=enp5s0 DEVICE6=enp5s0');
    expect(run.ipconfigCalls).toEqual([`-t 2 -d ${IP_VALUE}`]);
  });

  it('enslaves bond members by their udev names', () => {
    const run = boot(
      `ifname=enp5s0:${NIC_MAC} ifname=enp6s0:${PEER_MAC} bond=bond0:enp5s0,enp6s0:mode=802.3ad ip=${ipValueOn('bond0')}`,
      [
        { name: 'ens2', mac: NIC_MAC, altnames: ['enp5s0'] },
        { name: 'ens3', mac: PEER_MAC, altnames: ['enp6s0'] },
      ],
    );

    expect(renames(run)).toEqual([]);
    expect(run.console).toContain('Enslaved ens2 to bond0');
    expect(run.console).toContain('Enslaved ens3 to bond0');
    expect(run.console).not.toContain('not found after');
    expect(run.result).toBe('DEVICE=bond0 DEVICE6=bond0');
    expect(run.ipconfigCalls).toEqual([`-t 2 -d ${ipValueOn('bond0')}`]);
  });

  it('creates a VLAN on the udev name of its parent', () => {
    const run = boot(`ifname=enp5s0:${NIC_MAC} vlan=enp5s0.122:enp5s0 ip=${ipValueOn('enp5s0.122')}`, [
      { name: 'ens2', mac: NIC_MAC, altnames: ['enp5s0'] },
    ]);

    expect(renames(run)).toEqual([]);
    expect(run.ipCalls).toContain('link add link ens2 name enp5s0.122 type vlan id 122');
    expect(run.console).not.toContain('WARN parent');
    expect(run.result).toBe('DEVICE=enp5s0.122 DEVICE6=enp5s0.122');
  });

  it('points the raced ipconfig at the udev name', () => {
    const run = boot(`ifname=enp5s0:${NIC_MAC} ip=${IP_VALUE} brokkr_net_race`, [
      { name: 'ens2', mac: NIC_MAC, altnames: ['enp5s0'] },
    ]);

    expect(renames(run)).toEqual([]);
    expect(run.ipconfigCalls).toEqual([`-t 90 -d ${ipValueOn('ens2')}`]);
    expect(run.console).toContain('net race succeeded (DEVICE=ens2)');
    expect(run.result).toBe('DEVICE=ens2 DEVICE6=ens2');
  });
});
