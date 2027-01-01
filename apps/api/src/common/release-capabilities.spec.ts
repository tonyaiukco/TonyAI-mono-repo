import { afterEach, describe, expect, it, vi } from 'vitest';
import { exitOnBootFailure } from '../observability/boot-failure';
import { parseEnabledCapabilities, RELEASE_CAPABILITIES, ReleaseCapabilityError } from './release-capabilities';

describe('parseEnabledCapabilities', () => {
  it.each([undefined, ''])('enables nothing when the setting is %j', (raw) => {
    expect([...parseEnabledCapabilities(raw)]).toEqual([]);
  });

  it('enables the names it is given', () => {
    expect([...parseEnabledCapabilities('natural_gas_v31')]).toEqual(['natural_gas_v31']);
    expect([...parseEnabledCapabilities(RELEASE_CAPABILITIES.join(','))]).toEqual([...RELEASE_CAPABILITIES]);
  });

  it.each([
    ['natural_gas_v32', /unknown capability: natural_gas_v32/],
    ['NATURAL_GAS_V31', /unknown capability: NATURAL_GAS_V31/],
    ['natural_gas_v31,other', /unknown capability: other/],
    ['natural_gas_v31,', /unknown capability: \(unprintable name\)/],
    [' natural_gas_v31', /unknown capability: \(unprintable name\)/],
    ['postgresql://owner:hunter2@db', /unknown capability: \(unprintable name\)/],
    ['natural_gas_v31,natural_gas_v31', /twice: natural_gas_v31/],
  ])('refuses %j', (raw, message) => {
    expect(() => parseEnabledCapabilities(raw)).toThrow(ReleaseCapabilityError);
    expect(() => parseEnabledCapabilities(raw)).toThrow(message);
  });
});

describe('bootEnabledCapabilities', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    vi.resetModules();
  });

  it('answers every later call with the first answer', async () => {
    vi.resetModules();
    process.env = { ...saved, ENABLED_CAPABILITIES: 'natural_gas_v31' };
    const { bootEnabledCapabilities } = await import('./release-capabilities');
    const first = bootEnabledCapabilities();
    process.env.ENABLED_CAPABILITIES = '';
    expect(bootEnabledCapabilities()).toBe(first);
    expect([...first]).toEqual(['natural_gas_v31']);
  });

  it('stops the API on an unknown name, and the log names it', async () => {
    vi.resetModules();
    process.env = { ...saved, ENABLED_CAPABILITIES: 'scope3' };
    const { bootEnabledCapabilities } = await import('./release-capabilities');
    const log = vi.fn();
    const exit = vi.fn();
    const failure = await Promise.resolve().then(bootEnabledCapabilities).catch((error: unknown) => error);
    await exitOnBootFailure(failure, { log, capture: vi.fn(), flush: () => Promise.resolve(), exit, flushLimitMs: 10 });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('scope3') }));
    expect(exit).toHaveBeenCalledWith(1);
  });
});
