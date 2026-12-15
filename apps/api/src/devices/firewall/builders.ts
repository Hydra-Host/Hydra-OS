// Serializes `FirewallRule`s to shell commands in either dialect; the only place that knows CLI syntax.
// iptables must emit the loopback/conntrack baseline (IPTABLES_RESET) and dual-stack rules explicitly, so a rule may yield several lines.

import { isIpv4 } from '../netplan/netplan-planner';
import type { FirewallAction, FirewallFormat, FirewallProto, FirewallRule } from './types';

/** Render one rule to its shell command(s) in `format`, newline-joined. */
export function serializeRule(rule: FirewallRule, format: FirewallFormat = 'ufw'): string {
  return format === 'iptables' ? serializeIptablesRule(rule) : serializeUfwRule(rule);
}

/** A single quote would terminate the shell-quoted argument; comments come from controlled constants and
 * imported labels, so strip rather than shell-escape. */
function commentSuffix(comment: string | undefined): string {
  if (!comment) return '';
  return ` comment '${comment.replace(/'/g, '')}'`;
}

function protoSuffix(proto: FirewallProto | undefined): string {
  return proto ? ` proto ${proto}` : '';
}

function serializeUfwRule(rule: FirewallRule): string {
  switch (rule.kind) {
    case 'named':
      return `ufw ${rule.action} ${rule.name}${commentSuffix(rule.comment)}`;

    case 'port': {
      const spec = rule.proto ? `${rule.port}/${rule.proto}` : rule.port;
      return `ufw ${rule.action} ${spec}${commentSuffix(rule.comment)}`;
    }

    case 'from': {
      const ifacePart = rule.iface ? ` in on ${rule.iface}` : '';
      const portPart = rule.port ? ` to any port ${rule.port}` : '';
      return `ufw ${rule.action}${ifacePart} from ${rule.src}${portPart}${protoSuffix(rule.proto)}${commentSuffix(rule.comment)}`;
    }

    case 'interface': {
      const portPart = rule.port ? ` to any port ${rule.port}` : '';
      return `ufw ${rule.action} ${rule.direction} on ${rule.iface}${portPart}${protoSuffix(rule.proto)}${commentSuffix(rule.comment)}`;
    }

    case 'route':
      return `ufw route ${rule.action} in on ${rule.inIface}${rule.outIface ? ` out on ${rule.outIface}` : ''}${commentSuffix(rule.comment)}`;

    case 'default':
      return `ufw default ${rule.policy} ${rule.direction}`;

    case 'reset':
      return 'ufw --force reset';

    case 'logging':
      return 'ufw logging on';

    case 'enable':
      return 'ufw --force enable';

    case 'sysctl':
      // persisted too: `sysctl -w` alone is lost on reboot, unlike the ansible task this replaces
      return [
        `sysctl -w ${rule.key}=${rule.value}`,
        `echo '${rule.key}=${rule.value}' > /etc/sysctl.d/60-${rule.key.replace(/\./g, '-')}.conf`,
      ].join('\n');

    case 'iptables': {
      // delete-then-add so reapplying doesn't stack duplicates
      const t = rule.table ? `-t ${rule.table} ` : '';
      const add = rule.insertAt ? `-I ${rule.chain} ${rule.insertAt}` : `-A ${rule.chain}`;
      return `iptables ${t}-D ${rule.chain} ${rule.rule} 2>/dev/null; iptables ${t}${add} ${rule.rule}`;
    }

    case 'shell':
      return rule.command;

    case 'boot-script':
      return [
        `cat > /usr/local/sbin/${rule.name}.sh <<'EOF'`,
        '#!/bin/sh',
        ...rule.rules.map(serializeUfwRule),
        'EOF',
        `chmod 755 /usr/local/sbin/${rule.name}.sh`,
        `cat > /etc/systemd/system/${rule.name}.service <<'EOF'`,
        '[Unit]',
        `Description=${rule.comment ?? rule.name}`,
        // netfilter-persistent's iptables-restore flushes the tables it loads, so it must run first
        'After=docker.service netbird.service network-online.target netfilter-persistent.service',
        'Wants=network-online.target',
        '[Service]',
        'Type=oneshot',
        `ExecStart=/usr/local/sbin/${rule.name}.sh`,
        'RemainAfterExit=yes',
        '[Install]',
        'WantedBy=multi-user.target',
        'EOF',
        `systemctl daemon-reload && systemctl enable --now ${rule.name}.service`,
      ].join('\n');
  }
}

const FAMILIES = ['v4', 'v6'] as const;
type Family = (typeof FAMILIES)[number];

const BIN: Record<Family, string> = { v4: 'iptables', v6: 'ip6tables' };

const TARGET: Record<Exclude<FirewallAction, 'limit'>, string> = { allow: 'ACCEPT', deny: 'DROP', reject: 'REJECT' };

/** iptables' equivalent of a ufw rule comment; double-quoted, so strip the same way. */
function iptComment(comment: string | undefined): string {
  if (!comment) return '';
  return `-m comment --comment "${comment.replace(/["\\]/g, '')}"`;
}

/** Append one match+action to `chain`. Empty spec parts are dropped. */
function append(
  family: Family,
  chain: string,
  spec: (string | undefined)[],
  action: FirewallAction,
  comment?: string,
): string {
  const bin = BIN[family];
  const match = spec.filter((s): s is string => !!s).join(' ');

  // ufw's `limit`: drop a source opening >6 new connections in 30s
  if (action === 'limit') {
    return [
      `${bin} -A ${chain} ${match} -m conntrack --ctstate NEW -m recent --set`,
      `${bin} -A ${chain} ${match} -m conntrack --ctstate NEW -m recent --update --seconds 30 --hitcount 6 -j DROP`,
      [bin, '-A', chain, match, iptComment(comment), '-j', 'ACCEPT'].filter((p) => p.length > 0).join(' '),
    ].join('\n');
  }

  return [bin, '-A', chain, match, iptComment(comment), '-j', TARGET[action]].filter((p) => p.length > 0).join(' ');
}

/** Both address families — ufw's default with IPv6 on. */
function appendBothFamilies(
  chain: string,
  spec: (string | undefined)[],
  action: FirewallAction,
  comment?: string,
): string {
  return FAMILIES.map((family) => append(family, chain, spec, action, comment)).join('\n');
}

/** Raw iptables has no packaged before-rules like ufw, so the flush is followed by the baseline ufw applies implicitly.
 * nat/mangle are v4-only: `ip6tables -t nat` errors on kernels without ip6table_nat. */
const IPTABLES_RESET: readonly string[] = [
  'iptables -P INPUT ACCEPT',
  'iptables -P FORWARD ACCEPT',
  'iptables -P OUTPUT ACCEPT',
  'iptables -F',
  'iptables -X',
  'iptables -t nat -F',
  'iptables -t nat -X',
  'iptables -t mangle -F',
  'iptables -t mangle -X',
  'ip6tables -P INPUT ACCEPT',
  'ip6tables -P FORWARD ACCEPT',
  'ip6tables -P OUTPUT ACCEPT',
  'ip6tables -F',
  'ip6tables -X',
  '# baseline ufw applies implicitly: loopback, conntrack, ICMP, DHCP client',
  'iptables -A INPUT -i lo -j ACCEPT',
  'iptables -A OUTPUT -o lo -j ACCEPT',
  'iptables -A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT',
  'iptables -A FORWARD -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT',
  'iptables -A INPUT -m conntrack --ctstate INVALID -j DROP',
  'iptables -A INPUT -p icmp --icmp-type echo-request -j ACCEPT',
  'iptables -A INPUT -p udp --sport 67 --dport 68 -j ACCEPT',
  'ip6tables -A INPUT -i lo -j ACCEPT',
  'ip6tables -A OUTPUT -o lo -j ACCEPT',
  'ip6tables -A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT',
  'ip6tables -A FORWARD -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT',
  'ip6tables -A INPUT -m conntrack --ctstate INVALID -j DROP',
  // NDP and PMTUD break without ICMPv6; ufw enumerates the types, we allow the protocol.
  'ip6tables -A INPUT -p ipv6-icmp -j ACCEPT',
  'ip6tables -A INPUT -p udp --sport 547 --dport 546 -j ACCEPT',
];

const DEFAULT_CHAIN = { incoming: 'INPUT', outgoing: 'OUTPUT', routed: 'FORWARD' } as const;

function serializeIptablesRule(rule: FirewallRule): string {
  switch (rule.kind) {
    case 'named':
      // app profiles are a ufw registry; the ports behind the name aren't in the rule
      return `# ufw app profile "${rule.name}" has no iptables equivalent — open its ports explicitly`;

    case 'port': {
      // `--dport` needs a `-p`; ufw with no proto opens both tcp and udp
      const protos = rule.proto ? [rule.proto] : (['tcp', 'udp'] as const);
      return protos
        .map((proto) => appendBothFamilies('INPUT', [`-p ${proto}`, `--dport ${rule.port}`], rule.action, rule.comment))
        .join('\n');
    }

    case 'from': {
      const family: Family = isIpv4(rule.src) ? 'v4' : 'v6';
      const iface = rule.iface ? `-i ${rule.iface}` : undefined;
      if (!rule.port) {
        const proto = rule.proto ? `-p ${rule.proto}` : undefined;
        return append(family, 'INPUT', [iface, proto, `-s ${rule.src}`], rule.action, rule.comment);
      }
      const protos = rule.proto ? [rule.proto] : (['tcp', 'udp'] as const);
      return protos
        .map((proto) =>
          append(
            family,
            'INPUT',
            [iface, `-p ${proto}`, `-s ${rule.src}`, `--dport ${rule.port}`],
            rule.action,
            rule.comment,
          ),
        )
        .join('\n');
    }

    case 'interface': {
      const chain = rule.direction === 'in' ? 'INPUT' : 'OUTPUT';
      const flag = rule.direction === 'in' ? '-i' : '-o';
      if (!rule.port) return appendBothFamilies(chain, [`${flag} ${rule.iface}`], rule.action, rule.comment);
      const protos = rule.proto ? [rule.proto] : (['tcp', 'udp'] as const);
      return protos
        .map((proto) =>
          appendBothFamilies(
            chain,
            [`${flag} ${rule.iface}`, `-p ${proto}`, `--dport ${rule.port}`],
            rule.action,
            rule.comment,
          ),
        )
        .join('\n');
    }

    case 'route':
      return appendBothFamilies(
        'FORWARD',
        [`-i ${rule.inIface}`, rule.outIface ? `-o ${rule.outIface}` : undefined],
        rule.action,
        rule.comment,
      );

    case 'default': {
      const chain = DEFAULT_CHAIN[rule.direction];
      const target = rule.policy === 'allow' ? 'ACCEPT' : 'DROP';
      return FAMILIES.map((family) => `${BIN[family]} -P ${chain} ${target}`).join('\n');
    }

    case 'reset':
      return IPTABLES_RESET.join('\n');

    case 'logging':
      // a rate-limited LOG at the tail of INPUT catches what the DROP policy discards
      return FAMILIES.map(
        (family) =>
          `${BIN[family]} -A INPUT -m limit --limit 3/min --limit-burst 10 -j LOG --log-prefix "[IPTABLES BLOCK] "`,
      ).join('\n');

    case 'enable':
      // rules are already live; what ufw's enable adds here is surviving a reboot
      return ['apt-get install -y iptables-persistent', 'netfilter-persistent save'].join('\n');

    // Dialect-independent: already raw commands.
    case 'sysctl':
    case 'iptables':
    case 'shell':
    case 'boot-script':
      return serializeUfwRule(rule);
  }
}
