import {
  ZoneTelemetrySettingsSchema,
  type ZoneTelemetrySettings,
  type ZoneTelemetrySettingsResponse,
} from '@repo/api-client';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { ZoneTelemetrySettingsForm } from '../zone-telemetry-settings-form';

const UNSET = Object.fromEntries(
  Object.keys(ZoneTelemetrySettingsSchema.shape).map((key) => [key, key === 'disabledSources' ? [] : null]),
) as unknown as ZoneTelemetrySettings;
const respond = (settings: ZoneTelemetrySettings): ZoneTelemetrySettingsResponse => ({
  settings,
  defaults: new Proxy({}, { get: () => 60 }) as ZoneTelemetrySettingsResponse['defaults'],
  allowedAddendumInputs: [],
});

// mirrors both pages: save, then the refetched settings replace the response prop
function Page({ initial, saved }: { initial: ZoneTelemetrySettings; saved: ZoneTelemetrySettings[] }) {
  const [response, setResponse] = useState(respond(initial));
  return (
    <ZoneTelemetrySettingsForm
      response={response}
      isSaving={false}
      onSave={async (body) => {
        saved.push(body);
        setResponse(respond(body));
      }}
    />
  );
}

// qa saw cleared settings stored as null while the form still showed the old numbers, so operators could not tell
describe('ZoneTelemetrySettingsForm', () => {
  it('shows cleared settings as blank after saving them as null', async () => {
    const saved: ZoneTelemetrySettings[] = [];
    render(<Page initial={{ ...UNSET, icmpIntervalSeconds: 90, pingCount: 7 }} saved={saved} />);
    const icmp = screen.getByLabelText('ICMP ping (s)') as HTMLInputElement;
    const ping = screen.getByLabelText('Ping count') as HTMLInputElement;
    expect([icmp.value, ping.value]).toEqual(['90', '7']);

    fireEvent.change(icmp, { target: { value: '' } });
    fireEvent.change(ping, { target: { value: '' } });
    await act(async () => {
      fireEvent.submit(icmp.closest('form')!);
    });

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ icmpIntervalSeconds: null, pingCount: null, remoteWrite: null, ext: null });
    expect([icmp.value, ping.value]).toEqual(['', '']);
  });

  it('saves the remote write and the extra agent options it loaded, and parses edited options as JSON', async () => {
    const saved: ZoneTelemetrySettings[] = [];
    render(<Page initial={{ ...UNSET, remoteWrite: 'clickhouse', ext: { quiet: true } }} saved={saved} />);
    const ext = screen.getByLabelText('Extra agent options (JSON)') as HTMLTextAreaElement;
    expect(JSON.parse(ext.value)).toEqual({ quiet: true });

    fireEvent.change(ext, { target: { value: '{ "flush_jitter": "5s" }' } });
    await act(async () => {
      fireEvent.submit(ext.closest('form')!);
    });

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ remoteWrite: 'clickhouse', ext: { flush_jitter: '5s' } });
  });

  it('saves cleared extra agent options as null', async () => {
    const saved: ZoneTelemetrySettings[] = [];
    render(<Page initial={{ ...UNSET, ext: { quiet: true } }} saved={saved} />);
    const ext = screen.getByLabelText('Extra agent options (JSON)') as HTMLTextAreaElement;

    fireEvent.change(ext, { target: { value: '' } });
    await act(async () => {
      fireEvent.submit(ext.closest('form')!);
    });

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ ext: null });
  });

  it('does not save extra agent options that are not a JSON object of plain values', async () => {
    const saved: ZoneTelemetrySettings[] = [];
    render(<Page initial={UNSET} saved={saved} />);
    const ext = screen.getByLabelText('Extra agent options (JSON)') as HTMLTextAreaElement;

    fireEvent.change(ext, { target: { value: '{ "debug": { "nested": 1 } }' } });
    await act(async () => {
      fireEvent.submit(ext.closest('form')!);
    });

    expect(await screen.findByText(/Enter a JSON object of up to 32/)).toBeTruthy();
    expect(saved).toHaveLength(0);
  });
});
