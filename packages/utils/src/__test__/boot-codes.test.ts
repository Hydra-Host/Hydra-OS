import { describe, expect, it } from 'vitest';
import { BOOT_CODE, BOOT_CODE_LIST, BOOT_CODES, BOOT_SEVERITIES, BOOT_STAGES, bootCodeSpec, type BootCode } from '..';

describe('BOOT_CODES', () => {
  it('keys every entry by its own code', () => {
    for (const [key, spec] of Object.entries(BOOT_CODES)) expect(spec.code).toBe(key);
  });

  it('gives every code a remedy naming an action', () => {
    for (const spec of Object.values(BOOT_CODES)) expect(spec.remedy.length).toBeGreaterThan(20);
  });

  it('gives every code a stage from BOOT_STAGES', () => {
    for (const spec of Object.values(BOOT_CODES)) expect(BOOT_STAGES).toContain(spec.stage);
  });

  it('uses the onb prefix exactly for the onboarding stage', () => {
    for (const spec of Object.values(BOOT_CODES)) {
      expect(spec.code.startsWith('ONB-')).toBe(spec.stage === 'onboarding');
    }
    expect(BOOT_CODE.addressNotOnNic).toBe('ONB-01');
    expect(BOOT_CODE.phoneHomeExpired).toBe('ONB-02');
  });

  it('keeps startup codes below the runtime range', () => {
    const startup = Object.keys(BOOT_CODES).filter((c) => c.startsWith('PXE-') && Number(c.slice(4)) < 100);
    expect(startup).toContain('PXE-06');
    expect(startup).not.toContain('PXE-101');
  });

  it('names the runtime pxe trail codes with their severities', () => {
    expect(BOOT_CODES['PXE-110'].severity).toBe('error');
    expect(BOOT_CODES['PXE-111'].severity).toBe('warn');
  });

  it('names PXE-112 and PXE-113 as errors', () => {
    expect(BOOT_CODES['PXE-112'].severity).toBe('error');
    expect(BOOT_CODES['PXE-113'].severity).toBe('error');
  });

  it('names both boot identities in the PXE-107 remedy', () => {
    expect(BOOT_CODES['PXE-107'].remedy).toMatch(/host NIC MAC/);
    expect(BOOT_CODES['PXE-107'].remedy).toMatch(/system UUID/);
  });

  it('tells the PXE-119 operator to wait for the hub reconciler or open the live device', () => {
    expect(BOOT_CODES['PXE-119'].remedy).toMatch(/hub/);
    expect(BOOT_CODES['PXE-119'].remedy).toMatch(/reconciler/);
  });

  it('names PXE-114 through PXE-119 and PXE-122 as errors with a titled remedy', () => {
    const codes: BootCode[] = ['PXE-114', 'PXE-115', 'PXE-116', 'PXE-117', 'PXE-118', 'PXE-119', 'PXE-122'];
    for (const code of codes) {
      expect(BOOT_CODES[code].severity).toBe('error');
      expect(BOOT_CODES[code].title.length).toBeGreaterThan(0);
      expect(BOOT_CODES[code].remedy).toMatch(/hub|console/);
    }
  });

  it('names ONB-01 and ONB-02 as errors whose remedies point at the hub pages', () => {
    const codes: BootCode[] = ['ONB-01', 'ONB-02'];
    for (const code of codes) {
      expect(BOOT_CODES[code].severity).toBe('error');
      expect(BOOT_CODES[code].title.length).toBeGreaterThan(0);
      expect(BOOT_CODES[code].remedy).toMatch(/hub/);
    }
    expect(BOOT_CODES['ONB-02'].remedy).toContain('ONB-01');
  });

  it('throws on an unknown code rather than returning undefined', () => {
    // @ts-expect-error exercising the runtime guard
    expect(() => bootCodeSpec('PXE-999')).toThrow('unknown boot code');
  });
});

describe('BOOT_CODE_LIST', () => {
  it('names every code once', () => {
    expect([...BOOT_CODE_LIST].sort()).toEqual(Object.values(BOOT_CODE).sort());
    expect([...BOOT_CODE_LIST].sort()).toEqual(Object.keys(BOOT_CODES).sort());
    expect(new Set(BOOT_CODE_LIST).size).toBe(BOOT_CODE_LIST.length);
  });
});

describe('BOOT_SEVERITIES', () => {
  it('covers every severity a code uses', () => {
    const used = new Set(Object.values(BOOT_CODES).map((spec) => spec.severity));
    for (const severity of used) expect(BOOT_SEVERITIES).toContain(severity);
  });
});
