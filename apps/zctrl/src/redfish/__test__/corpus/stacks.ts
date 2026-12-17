export interface CorpusStack {
  readonly vendor: string;
  readonly controller: string;
  readonly model: string;
  readonly sidecar: boolean;
  readonly fixture: string;
}

export const FIXTURE_NAME =
  /^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:[.-][a-z0-9]+)*__bios-[a-z0-9]+(?:[.-][a-z0-9]+)*__bmc-[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

export const CORPUS_STACKS: readonly CorpusStack[] = [
  {
    vendor: 'aivres',
    controller: 'ast2600',
    model: 'kr6288-x2-a0-r0-00',
    sidecar: false,
    fixture: 'aivres-ast2600/kr6288-x2-a0-r0-00__bios-06.09.01__bmc-5.20.00',
  },
  {
    vendor: 'aivres',
    controller: 'openbmc',
    model: 'kr9288x3',
    sidecar: true,
    fixture: 'aivres-openbmc/kr9288x3__bios-03.03.01__bmc-2.01.e1',
  },
  {
    vendor: 'ami',
    controller: 'bmc',
    model: '38810600',
    sidecar: false,
    fixture: 'ami-megarac/hpe-cray-xd670__bios-cuxd670-5.32-v2.04__bmc-1.20.00',
  },
  {
    vendor: 'ami',
    controller: 'bmc',
    model: '41062141930',
    sidecar: true,
    fixture: 'ami-megarac/asrockrack-board__bios-p3.50__bmc-1.23.0',
  },
  {
    vendor: 'ami',
    controller: 'bmc',
    model: '514222860',
    sidecar: true,
    fixture: 'ami-megarac/tencent-board__bios-1.20.00__bmc-1.25.2',
  },
  {
    vendor: 'ami',
    controller: 'openbmc',
    model: 'intel',
    sidecar: true,
    fixture: 'aivres-openbmc/fru-null-board__bios-03.03.01__bmc-2.01.e1',
  },
  {
    vendor: 'cisco',
    controller: 'cbmc',
    model: 'cai-845a-m8',
    sidecar: true,
    fixture: 'cisco-cbmc/cai-845a-m8__bios-1.6.0__bmc-2.0-1.250096',
  },
  {
    vendor: 'dell',
    controller: 'idrac9',
    model: 'r760xa',
    sidecar: true,
    fixture: 'idrac9/poweredge-r760xa__bios-2.4.4__bmc-7.10.90.00',
  },
  {
    vendor: 'dell',
    controller: 'idrac9',
    model: 'r7615',
    sidecar: true,
    fixture: 'idrac9/poweredge-r7615__bios-1.12.4__bmc-7.20.30.50',
  },
  {
    vendor: 'dell',
    controller: 'idrac9',
    model: 'xe9680',
    sidecar: true,
    fixture: 'idrac9/poweredge-xe9680__bios-2.9.4__bmc-7.20.80.50',
  },
  {
    vendor: 'hp',
    controller: 'ilo4',
    model: 'dl360',
    sidecar: true,
    fixture: 'ilo4/proliant-dl360-gen9__bios-p89-v2.42__bmc-2.80',
  },
  {
    vendor: 'lenovo',
    controller: 'xcc3',
    model: 'sr675',
    sidecar: true,
    fixture: 'xcc2/thinksystem-sr675-v3__bios-qge122d__bmc-qgx336d-5.10',
  },
  {
    vendor: 'lenovo',
    controller: 'xcc3',
    model: 'sr680a',
    sidecar: true,
    fixture: 'xcc2/thinksystem-sr680a-v3__bios-r3e106i__bmc-r3x308m-3.10',
  },
  {
    vendor: 'lenovo',
    controller: 'xcc3',
    model: 'sr780a',
    sidecar: true,
    fixture: 'xcc2/thinksystem-sr780a-v3__bios-r3e108c__bmc-r3x314r-5.10',
  },
  {
    vendor: 'supermicro',
    controller: 'aspeed',
    model: 'superserver',
    sidecar: true,
    fixture: 'supermicro/super-server__bios-3.4__bmc-3.93',
  },
  {
    vendor: 'supermicro',
    controller: 'aspeed',
    model: 'sys-2029tp-hc1r',
    sidecar: true,
    fixture: 'supermicro/sys-2029tp-hc1r-g2-fs011__bios-4.0__bmc-01.74.13',
  },
  {
    vendor: 'supermicro',
    controller: 'aspeed',
    model: 'sys-4029gp-trt2',
    sidecar: true,
    fixture: 'supermicro/sys-4029gp-trt2__bios-4.0__bmc-6.64',
  },
  {
    vendor: 'supermicro',
    controller: 'aspeed',
    model: 'sys-421ge-nbrt',
    sidecar: false,
    fixture: 'supermicro/sys-421ge-nbrt-lcc__bios-2.6a__bmc-01.03.30',
  },
  {
    vendor: 'supermicro',
    controller: 'aspeed',
    model: 'sys-821ge-tnhr',
    sidecar: true,
    fixture: 'supermicro/sys-821ge-tnhr-lc0-hp001__bios-2.5a__bmc-01.01.06',
  },
  {
    vendor: 'supermicro',
    controller: 'openbmc',
    model: 'r12spd',
    sidecar: true,
    fixture: 'supermicro-openbmc/r12spd__bios-1.2a__bmc-51.02.25.00',
  },
];

export function sampleKey(stack: { readonly vendor: string; readonly controller: string; readonly model: string }): string {
  return `${stack.vendor}/${stack.controller}/${stack.model}`;
}

export function corpusStack(sample: string): CorpusStack {
  const found = CORPUS_STACKS.find((stack) => sampleKey(stack) === sample);
  if (found === undefined) throw new Error(`no corpus stack for ${sample}`);
  return found;
}
