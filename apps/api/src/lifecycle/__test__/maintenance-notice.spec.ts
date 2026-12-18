import { describe, expect, it } from 'vitest';
import { activeMaintenanceNotice } from '../maintenance-notice';

const END = new Date('2026-12-20T00:00:00.000Z');

describe('activeMaintenanceNotice', () => {
  it('returns null when neither window is open', () => {
    expect(activeMaintenanceNotice(null, null)).toBeNull();
  });

  it('reports the device scope with the device message and end time', () => {
    expect(activeMaintenanceNotice({ message: 'DIMM swap', expectedEndAt: END }, null)).toEqual({
      scope: 'device',
      message: 'DIMM swap',
      expectedEndAt: END,
    });
  });

  it('prefers the device window over the zone window', () => {
    const notice = activeMaintenanceNotice({ message: 'Device note' }, { message: 'Zone note', expectedEndAt: END });
    expect(notice).toEqual({ scope: 'device', message: 'Device note', expectedEndAt: null });
  });

  it('fills a message-less device window from the zone window', () => {
    expect(activeMaintenanceNotice({ message: null }, { message: 'Zone note' })?.message).toBe('Zone note');
  });

  it('uses the device fallback message when no window carries one', () => {
    expect(activeMaintenanceNotice({ message: null }, null)?.message).toBe('This server is under maintenance');
  });

  it('reports the zone scope when only the zone has a window', () => {
    expect(activeMaintenanceNotice(null, { message: 'Planned power work', expectedEndAt: END })).toEqual({
      scope: 'zone',
      message: 'Planned power work',
      expectedEndAt: END,
    });
  });

  it('uses the data center fallback message for a message-less zone window', () => {
    expect(activeMaintenanceNotice(null, { message: null })?.message).toBe('This data center is under maintenance');
  });
});
