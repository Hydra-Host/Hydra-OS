import { zodResolver } from '@hookform/resolvers/zod';
import {
  ZONE_TELEMETRY_DEFAULT_REMOTE_WRITE,
  ZONE_TELEMETRY_REMOTE_WRITE_MODES,
  ZONE_TELEMETRY_SOURCES,
  ZoneTelemetryExtSchema,
  ZoneTelemetrySettingsSchema,
  type ZoneTelemetrySettings,
  type ZoneTelemetrySettingsResponse,
  type ZoneTelemetrySource,
} from '@repo/api-client';
import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { Label } from '@repo/ui/components/label';
import { Switch } from '@repo/ui/components/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@repo/ui/components/table';
import { FormNumberInput } from '@repo/ui/form/form-number-input';
import { FormSelect } from '@repo/ui/form/form-select';
import { FormTextarea } from '@repo/ui/form/form-textarea';
import { Activity, FileCode, Send } from 'lucide-react';
import { Fragment, useEffect } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';

// blank = use the default, so every number is optional here and sent as null; bounds come from the contract
const DEFAULT_REMOTE_WRITE = 'default';

function parseExt(text: string): ZoneTelemetrySettings['ext'] | undefined {
  if (!text.trim()) return null;
  try {
    const parsed = ZoneTelemetryExtSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const telemetryFormSchema = ZoneTelemetrySettingsSchema.partial()
  .omit({ disabledSources: true, remoteWrite: true, ext: true })
  .extend({
    addendum: z.string(),
    remoteWrite: z.enum([DEFAULT_REMOTE_WRITE, ...ZONE_TELEMETRY_REMOTE_WRITE_MODES]),
    ext: z.string().refine((text) => parseExt(text) !== undefined, {
      message: 'Enter a JSON object of up to 32 snake_case option names, each set to a string, a number or a boolean.',
    }),
    // checked = collected; stored inverted as the disabled list so a missing row means everything runs
    enabledSources: z.object({ icmp: z.boolean(), ipmi: z.boolean(), redfish: z.boolean(), snmp: z.boolean() }),
  });

type TelemetryFormData = z.infer<typeof telemetryFormSchema>;
type NumberField = Exclude<keyof ZoneTelemetrySettings, 'addendum' | 'disabledSources' | 'remoteWrite' | 'ext'>;
type FieldGroup = 'interval' | 'timeout' | 'zctrl' | 'throttle' | 'agent';

// keyed by every contract number, so a new setting cannot be left off the panel
const NUMBER_FIELDS: Record<NumberField, { group: FieldGroup; label: string; description: string }> = {
  icmpIntervalSeconds: {
    group: 'interval',
    label: 'ICMP ping (s)',
    description: 'Reachability probes for every device.',
  },
  chassisStatusIntervalSeconds: {
    group: 'interval',
    label: 'Chassis status (s)',
    description: 'Server power, fault flags and BMC sensor readings, switch CPU.',
  },
  sensorsIntervalSeconds: {
    group: 'interval',
    label: 'Sensors (s)',
    description: 'Server temperatures, fans and power, the CDU slow tier, switch ports and sensors.',
  },
  healthIntervalSeconds: {
    group: 'interval',
    label: 'Health (s)',
    description: 'Server drive and NIC health, switch system info and storage.',
  },
  inventoryIntervalSeconds: {
    group: 'interval',
    label: 'Inventory (s)',
    description: 'Server CPU, GPU and FRU identity, switch hardware inventory.',
  },
  pduSnmpIntervalSeconds: {
    group: 'interval',
    label: 'PDU SNMP (s)',
    description: 'PDU power and outlet polling.',
  },
  cduIntervalSeconds: {
    group: 'interval',
    label: 'CDU fast tier (s)',
    description: 'CDU leak, pump and PSU status.',
  },
  scrapeTimeoutSeconds: {
    group: 'timeout',
    label: 'Sensor scrape timeout (s)',
    description: 'Must be below every server interval.',
  },
  snmpTimeoutSeconds: {
    group: 'timeout',
    label: 'SNMP timeout (s)',
    description: 'Each PDU and switch SNMP poll. Must be below the PDU SNMP interval.',
  },
  pingCount: { group: 'timeout', label: 'Ping count', description: 'ICMP packets per probe.' },
  activeDeviceRescanSeconds: {
    group: 'zctrl',
    label: 'Device rescan (s)',
    description: 'How often zone controllers pick up added or removed devices.',
  },
  unresolvedRetrySeconds: {
    group: 'zctrl',
    label: 'Unresolved retry (s)',
    description: 'Retry for devices missing credentials or an address.',
  },
  snmpProbeSeconds: {
    group: 'zctrl',
    label: 'SNMP health probe (s)',
    description: 'Reachability and credential check of each PDU and switch; sets its collection state.',
  },
  stateRefreshSeconds: {
    group: 'zctrl',
    label: 'State refresh (s)',
    description: 'Rewrite of unchanged device states. Must be below the state TTL.',
  },
  stateTtlSeconds: {
    group: 'zctrl',
    label: 'State TTL (s)',
    description: 'A device with no state refresh for this long shows as no data.',
  },
  halfOpenCooldownSeconds: {
    group: 'zctrl',
    label: 'Throttle cooldown (s)',
    description: 'Wait before a throttled device is retried one tier less severe.',
  },
  targetRefreshSeconds: {
    group: 'zctrl',
    label: 'Target refresh (s)',
    description:
      'Backstop re-read of a device role, address and credentials; a change is pushed to the zone controllers at once.',
  },
  degradeAfter: {
    group: 'throttle',
    label: 'Degrade after',
    description: 'Failures in a row before a device is slowed down.',
  },
  unauthorizedAfter: {
    group: 'throttle',
    label: 'Unauthorized after',
    description: 'Credential rejections in a row before collection stops.',
  },
  suspendAfter: {
    group: 'throttle',
    label: 'Suspend after',
    description: 'Unreachable results in a row before collection stops.',
  },
  recoverSuccesses: {
    group: 'throttle',
    label: 'Recover after',
    description: 'Successes in a row before a device is collected in full again.',
  },
  redfishHostConcurrency: {
    group: 'throttle',
    label: 'Redfish per BMC',
    description: 'Concurrent Redfish requests to one BMC.',
  },
  ipmiHostConcurrency: {
    group: 'throttle',
    label: 'IPMI per BMC',
    description: 'Concurrent IPMI commands to one BMC.',
  },
  probeTimeoutSeconds: {
    group: 'throttle',
    label: 'Redfish request timeout (s)',
    description: 'One request in a sensor scrape. Must be below the scrape timeout.',
  },
  agentIntervalSeconds: {
    group: 'agent',
    label: 'Agent interval (s)',
    description: 'Default collection interval of the telegraf agent and of its own metrics.',
  },
  flushIntervalSeconds: {
    group: 'agent',
    label: 'Flush interval (s)',
    description: 'How often telegraf sends its buffered metrics.',
  },
  metricBatchSize: {
    group: 'agent',
    label: 'Batch size',
    description: 'Metrics in one write. Must not be above the buffer limit.',
  },
  metricBufferLimit: {
    group: 'agent',
    label: 'Buffer limit',
    description: 'Metrics kept per output while writes fail. Past it, telegraf drops the oldest.',
  },
};

const REMOTE_WRITE_OPTIONS = [
  { value: DEFAULT_REMOTE_WRITE, label: `Default (${ZONE_TELEMETRY_DEFAULT_REMOTE_WRITE})` },
  ...ZONE_TELEMETRY_REMOTE_WRITE_MODES.map((mode) => ({ value: mode, label: mode })),
];

const SOURCE_FIELDS: ReadonlyArray<{ name: ZoneTelemetrySource; label: string; description: string }> = [
  { name: 'icmp', label: 'ICMP', description: 'Ping of every device address.' },
  {
    name: 'ipmi',
    label: 'IPMI',
    description: 'Fills every reading Redfish lacks: chassis status flags, BMC sensors and FRU board fields.',
  },
  {
    name: 'redfish',
    label: 'Redfish',
    description: 'Primary BMC source: sensors, health, power state and identity. Also CDUs.',
  },
  { name: 'snmp', label: 'SNMP', description: 'PDUs and switches.' },
];

const NUMBER_FIELD_NAMES = Object.keys(NUMBER_FIELDS).filter((name): name is NumberField => name in NUMBER_FIELDS);

const fieldsIn = (group: FieldGroup) => NUMBER_FIELD_NAMES.filter((name) => NUMBER_FIELDS[name].group === group);

function toFormData(settings: ZoneTelemetrySettings): TelemetryFormData {
  return {
    icmpIntervalSeconds: settings.icmpIntervalSeconds ?? undefined,
    chassisStatusIntervalSeconds: settings.chassisStatusIntervalSeconds ?? undefined,
    sensorsIntervalSeconds: settings.sensorsIntervalSeconds ?? undefined,
    healthIntervalSeconds: settings.healthIntervalSeconds ?? undefined,
    inventoryIntervalSeconds: settings.inventoryIntervalSeconds ?? undefined,
    pduSnmpIntervalSeconds: settings.pduSnmpIntervalSeconds ?? undefined,
    cduIntervalSeconds: settings.cduIntervalSeconds ?? undefined,
    scrapeTimeoutSeconds: settings.scrapeTimeoutSeconds ?? undefined,
    snmpTimeoutSeconds: settings.snmpTimeoutSeconds ?? undefined,
    pingCount: settings.pingCount ?? undefined,
    activeDeviceRescanSeconds: settings.activeDeviceRescanSeconds ?? undefined,
    unresolvedRetrySeconds: settings.unresolvedRetrySeconds ?? undefined,
    snmpProbeSeconds: settings.snmpProbeSeconds ?? undefined,
    stateRefreshSeconds: settings.stateRefreshSeconds ?? undefined,
    stateTtlSeconds: settings.stateTtlSeconds ?? undefined,
    halfOpenCooldownSeconds: settings.halfOpenCooldownSeconds ?? undefined,
    targetRefreshSeconds: settings.targetRefreshSeconds ?? undefined,
    degradeAfter: settings.degradeAfter ?? undefined,
    unauthorizedAfter: settings.unauthorizedAfter ?? undefined,
    suspendAfter: settings.suspendAfter ?? undefined,
    recoverSuccesses: settings.recoverSuccesses ?? undefined,
    redfishHostConcurrency: settings.redfishHostConcurrency ?? undefined,
    ipmiHostConcurrency: settings.ipmiHostConcurrency ?? undefined,
    probeTimeoutSeconds: settings.probeTimeoutSeconds ?? undefined,
    agentIntervalSeconds: settings.agentIntervalSeconds ?? undefined,
    flushIntervalSeconds: settings.flushIntervalSeconds ?? undefined,
    metricBatchSize: settings.metricBatchSize ?? undefined,
    metricBufferLimit: settings.metricBufferLimit ?? undefined,
    remoteWrite: settings.remoteWrite ?? DEFAULT_REMOTE_WRITE,
    ext: settings.ext === null ? '' : JSON.stringify(settings.ext, null, 2),
    addendum: settings.addendum ?? '',
    enabledSources: {
      icmp: !settings.disabledSources?.includes('icmp'),
      ipmi: !settings.disabledSources?.includes('ipmi'),
      redfish: !settings.disabledSources?.includes('redfish'),
      snmp: !settings.disabledSources?.includes('snmp'),
    },
  };
}

function toBody(form: TelemetryFormData): ZoneTelemetrySettings {
  return {
    icmpIntervalSeconds: form.icmpIntervalSeconds ?? null,
    chassisStatusIntervalSeconds: form.chassisStatusIntervalSeconds ?? null,
    sensorsIntervalSeconds: form.sensorsIntervalSeconds ?? null,
    healthIntervalSeconds: form.healthIntervalSeconds ?? null,
    inventoryIntervalSeconds: form.inventoryIntervalSeconds ?? null,
    pduSnmpIntervalSeconds: form.pduSnmpIntervalSeconds ?? null,
    cduIntervalSeconds: form.cduIntervalSeconds ?? null,
    scrapeTimeoutSeconds: form.scrapeTimeoutSeconds ?? null,
    snmpTimeoutSeconds: form.snmpTimeoutSeconds ?? null,
    pingCount: form.pingCount ?? null,
    activeDeviceRescanSeconds: form.activeDeviceRescanSeconds ?? null,
    unresolvedRetrySeconds: form.unresolvedRetrySeconds ?? null,
    snmpProbeSeconds: form.snmpProbeSeconds ?? null,
    stateRefreshSeconds: form.stateRefreshSeconds ?? null,
    stateTtlSeconds: form.stateTtlSeconds ?? null,
    halfOpenCooldownSeconds: form.halfOpenCooldownSeconds ?? null,
    targetRefreshSeconds: form.targetRefreshSeconds ?? null,
    degradeAfter: form.degradeAfter ?? null,
    unauthorizedAfter: form.unauthorizedAfter ?? null,
    suspendAfter: form.suspendAfter ?? null,
    recoverSuccesses: form.recoverSuccesses ?? null,
    redfishHostConcurrency: form.redfishHostConcurrency ?? null,
    ipmiHostConcurrency: form.ipmiHostConcurrency ?? null,
    probeTimeoutSeconds: form.probeTimeoutSeconds ?? null,
    agentIntervalSeconds: form.agentIntervalSeconds ?? null,
    flushIntervalSeconds: form.flushIntervalSeconds ?? null,
    metricBatchSize: form.metricBatchSize ?? null,
    metricBufferLimit: form.metricBufferLimit ?? null,
    remoteWrite: form.remoteWrite === DEFAULT_REMOTE_WRITE ? null : form.remoteWrite,
    ext: parseExt(form.ext) ?? null,
    addendum: form.addendum.trim() ? form.addendum : null,
    disabledSources: ZONE_TELEMETRY_SOURCES.filter((source) => !form.enabledSources[source]),
  };
}

interface ZoneTelemetrySettingsFormProps {
  response: ZoneTelemetrySettingsResponse;
  isSaving: boolean;
  onSave: (body: ZoneTelemetrySettings) => Promise<void>;
}

export function ZoneTelemetrySettingsForm({ response, isSaving, onSave }: ZoneTelemetrySettingsFormProps) {
  const { control, handleSubmit, reset } = useForm<TelemetryFormData>({
    resolver: zodResolver(telemetryFormSchema),
    defaultValues: toFormData(response.settings),
  });

  useEffect(() => {
    reset(toFormData(response.settings));
  }, [response, reset]);

  const sections: ReadonlyArray<{
    title: string;
    note: string | null;
    fields: ReadonlyArray<{ name: NumberField; label: string; description: string }>;
  }> = [
    {
      title: 'Collection intervals',
      note: null,
      fields: fieldsIn('interval').map((name) => ({ name, ...NUMBER_FIELDS[name] })),
    },
    { title: 'Timeouts', note: null, fields: fieldsIn('timeout').map((name) => ({ name, ...NUMBER_FIELDS[name] })) },
    {
      title: 'Zone controller discovery',
      note: "A blank value falls back to the zone controller's environment variable, then the default.",
      fields: fieldsIn('zctrl').map((name) => ({ name, ...NUMBER_FIELDS[name] })),
    },
    {
      title: 'Throttling and BMC load',
      note: "A blank value falls back to the zone controller's and telegraf-manager's environment variables, then the default.",
      fields: fieldsIn('throttle').map((name) => ({ name, ...NUMBER_FIELDS[name] })),
    },
  ];

  return (
    <form onSubmit={handleSubmit((formData) => onSave(toBody(formData)))} className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Activity className="h-5 w-5" />
            Collection
          </CardTitle>
          <CardDescription>
            Collection sources, intervals and timeouts for this zone. Leave a value blank to use the default. Changes
            reach the zone&apos;s zone controllers within about two minutes, without a redeploy.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <div className="space-y-3">
            <p className="text-muted-foreground text-sm">
              Sources. Switching one off stops that protocol for every device in the zone; its series stop arriving.
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              {SOURCE_FIELDS.map((source) => (
                <Controller
                  key={source.name}
                  control={control}
                  name={`enabledSources.${source.name}`}
                  render={({ field }) => (
                    <div className="flex items-start gap-3">
                      <Switch
                        id={`source-${source.name}`}
                        checked={field.value}
                        onCheckedChange={field.onChange}
                        className="mt-0.5"
                      />
                      <div className="space-y-0.5">
                        <Label htmlFor={`source-${source.name}`}>{source.label}</Label>
                        <p className="text-muted-foreground text-xs">{source.description}</p>
                      </div>
                    </div>
                  )}
                />
              ))}
            </div>
          </div>

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-40">Value</TableHead>
                <TableHead>Parameter</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sections.map((section) => (
                <Fragment key={section.title}>
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={2} className="bg-muted/40 py-2">
                      <span className="font-medium">{section.title}</span>
                      {section.note !== null && (
                        <span className="text-muted-foreground ml-2 text-xs">{section.note}</span>
                      )}
                    </TableCell>
                  </TableRow>
                  {section.fields.map((param) => (
                    <TableRow key={param.name}>
                      <TableCell>
                        <FormNumberInput
                          control={control}
                          name={param.name}
                          label={param.label}
                          hideLabel
                          placeholder={String(response.defaults[param.name])}
                        />
                      </TableCell>
                      <TableCell>
                        <div className="font-medium">{param.label}</div>
                        <div className="text-muted-foreground text-xs">{param.description}</div>
                      </TableCell>
                    </TableRow>
                  ))}
                </Fragment>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Send className="h-5 w-5" />
            Agent and outputs
          </CardTitle>
          <CardDescription>
            The telegraf agent and where it sends metrics. telegraf-manager writes these into the telegraf config of
            each zone controller that runs the telegraf job. Leave a value blank to use the default.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <FormSelect
            control={control}
            name="remoteWrite"
            label="Remote write"
            options={REMOTE_WRITE_OPTIONS}
            description="An output with no credentials in the zone controller job is left out. If no chosen output has credentials, telegraf sends to the one that has."
            className="max-w-sm"
          />
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-40">Value</TableHead>
                <TableHead>Parameter</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {fieldsIn('agent').map((name) => (
                <TableRow key={name}>
                  <TableCell>
                    <FormNumberInput
                      control={control}
                      name={name}
                      label={NUMBER_FIELDS[name].label}
                      hideLabel
                      placeholder={String(response.defaults[name])}
                    />
                  </TableCell>
                  <TableCell>
                    <div className="font-medium">{NUMBER_FIELDS[name].label}</div>
                    <div className="text-muted-foreground text-xs">{NUMBER_FIELDS[name].description}</div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <FormTextarea
            control={control}
            name="ext"
            label="Extra agent options (JSON)"
            rows={4}
            spellCheck={false}
            className="font-mono text-xs"
            placeholder={'{ "flush_jitter": "5s", "debug": false }'}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileCode className="h-5 w-5" />
            Addendum
          </CardTitle>
          <CardDescription>
            Extra Telegraf inputs for prototyping a collection without a deploy. Only{' '}
            {response.allowedAddendumInputs.map((name) => `[[inputs.${name}]]`).join(', ')} tables are accepted;
            outputs, processors, environment variables, file paths and addresses of the zone controller host are
            rejected. Every series is tagged <code>origin=&quot;addendum&quot;</code>.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FormTextarea
            control={control}
            name="addendum"
            label="Telegraf TOML"
            rows={12}
            spellCheck={false}
            className="font-mono text-xs"
            placeholder={'[[inputs.snmp]]\n  agents = ["udp://10.0.0.5:161"]\n  interval = "60s"'}
          />
        </CardContent>
      </Card>

      <Button type="submit" disabled={isSaving}>
        {isSaving ? 'Saving...' : 'Save Telemetry Settings'}
      </Button>
    </form>
  );
}
