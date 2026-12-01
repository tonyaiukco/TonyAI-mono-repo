import { describe, expect, it, vi } from 'vitest';
import { EvidenceAssistantConfigError, readEvidenceAssistantConfig } from './evidence-assistant-config';

/** inc29-evidence-assistant task 6.1: the two settings, read once at boot (D8); off by default since phase3. */
describe('readEvidenceAssistantConfig', () => {
  it('defaults to off at 1 percent: the assistant is off unless its setting switches it on (phase3)', () => {
    expect(readEvidenceAssistantConfig({})).toEqual({ enabled: false, tolerancePercent: '1' });
    expect(readEvidenceAssistantConfig({ EVIDENCE_ASSISTANT_TOLERANCE_PERCENT: '2.5' })).toEqual({ enabled: false, tolerancePercent: '2.5' });
  });

  it('reads on and off', () => {
    expect(readEvidenceAssistantConfig({ EVIDENCE_ASSISTANT: 'on' })).toEqual({ enabled: true, tolerancePercent: '1' });
    expect(readEvidenceAssistantConfig({ EVIDENCE_ASSISTANT: 'off' })).toEqual({ enabled: false, tolerancePercent: '1' });
  });

  it('starts no reader with no setting, and starts it when switched on', async () => {
    const { EvidenceAssistantRuntime } = await import('./evidence-assistant-runtime');
    const start = vi.fn(async () => undefined);
    const reader = { start } as unknown as ConstructorParameters<typeof EvidenceAssistantRuntime>[0];
    const saved = process.env.EVIDENCE_ASSISTANT;
    delete process.env.EVIDENCE_ASSISTANT;
    try {
      const off = new EvidenceAssistantRuntime(reader);
      off.onModuleInit();
      expect(off.enabled).toBe(false);
      expect(start).not.toHaveBeenCalled();
      const on = new EvidenceAssistantRuntime(reader, readEvidenceAssistantConfig({ EVIDENCE_ASSISTANT: 'on' }));
      on.onModuleInit();
      expect(on.enabled).toBe(true);
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      if (saved === undefined) delete process.env.EVIDENCE_ASSISTANT;
      else process.env.EVIDENCE_ASSISTANT = saved;
    }
  });

  it.each(['true', 'OFF', '0', '', ' off'])('refuses the switch %j', (value) => {
    expect(() => readEvidenceAssistantConfig({ EVIDENCE_ASSISTANT: value })).toThrow(EvidenceAssistantConfigError);
  });

  it.each(['0', '1.25', '100', '0.5', '99.99', '100.00', '7'])('accepts the tolerance %s', (value) => {
    expect(readEvidenceAssistantConfig({ EVIDENCE_ASSISTANT_TOLERANCE_PERCENT: value }).tolerancePercent).toBe(value);
  });

  it.each(['1.255', '-1', '101', '1,5', '', '1e1', '100.01', ' 1', '.5', '1.', 'NaN'])('refuses the tolerance %j', (value) => {
    expect(() => readEvidenceAssistantConfig({ EVIDENCE_ASSISTANT_TOLERANCE_PERCENT: value })).toThrow(/0 to 100 with at most two decimals/);
  });
});
