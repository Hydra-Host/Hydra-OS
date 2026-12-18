import { describe, expect, it } from 'vitest';
import { flattenCustomizations } from '../flatten-customizations';

describe('flattenCustomizations', () => {
  it('should return null for null input', () => {
    expect(flattenCustomizations(null)).toBeNull();
  });

  it('should return null for undefined input', () => {
    expect(flattenCustomizations(undefined)).toBeNull();
  });

  it('should return null for an empty object', () => {
    expect(flattenCustomizations({})).toBeNull();
  });

  it('should flatten single-select string values', () => {
    const result = flattenCustomizations({
      gpuDriver: 'nvidia-driver-580',
      gpuFramework: 'cuda-12.6',
    });
    expect(result).toEqual(['nvidia-driver-580', 'cuda-12.6']);
  });

  it('should flatten multi-select array values', () => {
    const result = flattenCustomizations({
      miscSoftware: ['docker', 'ollama'],
    });
    expect(result).toEqual(['docker', 'ollama']);
  });

  it('should flatten mixed single-select and multi-select values', () => {
    const result = flattenCustomizations({
      gpuDriver: 'nvidia-driver-580',
      gpuFramework: 'cuda-13-1',
      miscSoftware: ['docker', 'ollama'],
    });
    expect(result).toEqual(['nvidia-driver-580', 'cuda-13-1', 'docker', 'ollama']);
  });

  it('should produce the same result regardless of key order', () => {
    const a = flattenCustomizations({
      gpuDriver: 'nvidia-driver-580',
      miscSoftware: ['docker'],
    });
    const b = flattenCustomizations({
      miscSoftware: ['docker'],
      gpuDriver: 'nvidia-driver-580',
    });
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a!.sort()).toEqual(b!.sort());
  });
});
