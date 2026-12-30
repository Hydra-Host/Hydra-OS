import { afterEach, describe, expect, it, vi } from 'vitest';
import { CreateSshKeyRequestSchema, DeploymentProjectNameSchema } from '@repo/api-client';
import { firstSchemaIssue, formatStorageLine, parseCustomizationsFlag } from '../format.js';

const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
  throw new Error('process.exit');
});

afterEach(() => {
  exitSpy.mockClear();
});

describe('formatStorageLine', () => {
  it('divides the summed drive capacity by count before formatting, not reporting a per-drive size equal to the sum', () => {
    // nvmeSize is the total across both drives (per the api-client contract), so 2 drives of 1000 GB each is nvmeSize=2000.
    expect(formatStorageLine(2, 2000, 'NVMe')).toBe('2x 1000 GB NVMe');
  });

  it('is a no-op division for a single drive', () => {
    expect(formatStorageLine(1, 1788, 'SSD')).toBe('1x 1.7 TB SSD');
  });

  it('returns null when count or size is missing', () => {
    expect(formatStorageLine(null, 1000, 'NVMe')).toBeNull();
    expect(formatStorageLine(2, null, 'NVMe')).toBeNull();
  });
});

describe('parseCustomizationsFlag', () => {
  it('returns null when the flag is undefined', () => {
    expect(parseCustomizationsFlag(undefined)).toBeNull();
  });

  it('returns null when the flag is an empty string', () => {
    expect(parseCustomizationsFlag('')).toBeNull();
  });

  it('parses valid JSON with string values', () => {
    const result = parseCustomizationsFlag('{"gpuDriver":"nvidia-driver-580"}');
    expect(result).toEqual({ gpuDriver: 'nvidia-driver-580' });
  });

  it('parses valid JSON with string-array values', () => {
    const result = parseCustomizationsFlag('{"miscSoftware":["docker","ollama"]}');
    expect(result).toEqual({ miscSoftware: ['docker', 'ollama'] });
  });

  it('parses valid JSON with mixed string and array values', () => {
    const input = JSON.stringify({ gpuDriver: 'nvidia-driver-580', miscSoftware: ['docker'] });
    expect(parseCustomizationsFlag(input)).toEqual({
      gpuDriver: 'nvidia-driver-580',
      miscSoftware: ['docker'],
    });
  });

  it('exits on malformed JSON', () => {
    expect(() => parseCustomizationsFlag('{not json}')).toThrow('process.exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits when JSON is a bare array (wrong shape)', () => {
    expect(() => parseCustomizationsFlag('["a","b"]')).toThrow('process.exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits when JSON is a number (wrong shape)', () => {
    expect(() => parseCustomizationsFlag('42')).toThrow('process.exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits when JSON is a bare string (wrong shape)', () => {
    expect(() => parseCustomizationsFlag('"just a string"')).toThrow('process.exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits when object values have the wrong type (nested object)', () => {
    expect(() => parseCustomizationsFlag('{"gpuDriver":{"nested":true}}')).toThrow('process.exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('returns null for the JSON literal "null"', () => {
    expect(parseCustomizationsFlag('null')).toBeNull();
  });

  it('accepts an empty object and returns it as-is', () => {
    expect(parseCustomizationsFlag('{}')).toEqual({});
  });
});

describe('firstSchemaIssue', () => {
  it('returns nothing for a plain name', () => {
    expect(firstSchemaIssue(CreateSshKeyRequestSchema.shape.name, 'My Laptop')).toBeUndefined();
    expect(firstSchemaIssue(DeploymentProjectNameSchema, 'Production')).toBeUndefined();
  });

  it('returns the schema message for a refused character', () => {
    expect(firstSchemaIssue(CreateSshKeyRequestSchema.shape.name, "Alice's laptop")).toMatch(/not allowed/);
    expect(firstSchemaIssue(DeploymentProjectNameSchema, 'R&amp;D')).toMatch(/not allowed/);
  });

  it('returns the required message for a blank name', () => {
    expect(firstSchemaIssue(CreateSshKeyRequestSchema.shape.name, '   ')).toBe('Name is required');
  });
});
