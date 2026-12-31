// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api';
import { emptyHeldEvidence, sendBulkUpload, type BulkSendOutcome } from '@/lib/bulk-flow-view';
import type { BulkPackagesResultDTO } from '@/lib/types';
import { MESSAGES } from '@/messages';
import { BULK_SEND_DEPS } from './deps';
import { PackagesPanel } from './packages-panel';

/**
 * What the panel says when a company leaves the selected one between two
 * formation steps: the API refuses the next step whole, and only the refusal
 * names what to do (Codex round 4, F36).
 */
vi.mock('./upload-summary', () => ({ UploadSummary: () => null }));
vi.mock('@/components/fuel-packages/package-sheet', () => ({
  PackageSheet: ({ onChanged }: { onChanged: () => void }) => <button data-testid="sheet-changed" onClick={onChanged} />,
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const UPLOAD = 'upload';
const pkg = { fuelBatchId: 'P-A', subsidiaryId: 'a', locationId: null, status: 'draft' as const, rows: 3, quantity: '30' };
const formed = (extra: Partial<BulkPackagesResultDTO> = {}): BulkPackagesResultDTO => ({
  uploadId: UPLOAD, packages: [pkg], formed: 1, outsideAccess: { rows: 0, quantity: '0' }, refused: [], stagedRows: 7, unfinished: true, ...extra,
});
const settled = formed({ formed: 0, stagedRows: 0 });
const refusal = () => new ApiError('x', 409, 'bulk_upload_outside_selected_company');

let host: HTMLElement;
let root: Root;
const at = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const show = (locale: 'en' | 'tr', initial: BulkSendOutcome | null) => act(async () => {
  root.render(
    <IntlProvider locale={locale} timeZone="UTC" messages={MESSAGES[locale]}>
      <PackagesPanel uploadId={UPLOAD} initial={initial} names={() => 'Example Haulage'} onChanged={() => undefined} onClose={() => undefined} />
    </IntlProvider>,
  );
});
const press = (id: string) => act(async () => { at(id)!.click(); });
const step = () => vi.spyOn(BULK_SEND_DEPS, 'formPackages');
const send = () => sendBulkUpload(BULK_SEND_DEPS, UPLOAD, { columns: {}, previewToken: 't' } as never, emptyHeldEvidence<File>());

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(BULK_SEND_DEPS, 'send').mockResolvedValue({ state: 'sent', rowsStaged: 10, formation: formed() } as never);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  toast.error.mockClear();
  toast.success.mockClear();
});

describe.each(['en', 'tr'] as const)('a company leaves between two formation steps, in %s', (locale) => {
  const reason = MESSAGES[locale].errors.codes.bulk_upload_outside_selected_company;
  const told = () => [host.querySelector('[role="alert"]')?.textContent ?? null, host.querySelectorAll('[data-testid="bulk-result-package"]').length];

  it('after a send: the package formed and the reason', async () => {
    step().mockRejectedValue(refusal());
    await show(locale, await send());
    expect(told()).toEqual([reason, 1]);
  });

  it('on a resume, and on the refresh a step on the package sheet makes; gone once a step goes through', async () => {
    const steps = step().mockResolvedValueOnce(formed()).mockRejectedValueOnce(refusal());
    await show(locale, null);
    expect(told()).toEqual([reason, 1]);
    // The refresh is refused at its first step: what is on screen is still formed.
    steps.mockRejectedValueOnce(refusal());
    await press('sheet-changed');
    expect(told()).toEqual([reason, 1]);
    steps.mockResolvedValueOnce(settled);
    await press('sheet-changed');
    expect(told()).toEqual([null, 1]);
    expect(at('bulk-resume')).toBeNull();
  });

  it('taken away while the next step runs, so that the same refusal is announced again', async () => {
    const steps = step().mockRejectedValue(refusal());
    await show(locale, await send());
    let refuse!: (error: unknown) => void;
    steps.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
    await press('bulk-resume');
    expect(told()).toEqual([null, 1]);
    await act(async () => refuse(refusal()));
    expect(told()).toEqual([reason, 1]);
  });
});

it('the documents are submitted once the next step is refused: the packages, the document chosen and the reason stay on screen', async () => {
  step().mockResolvedValueOnce(formed()).mockRejectedValue(refusal());
  const sent = await send();
  const submit = vi.spyOn(BULK_SEND_DEPS, 'submitPackages');
  await show('en', { ...sent, packages: sent.packages.map((p) => ({ ...p, outcome: { kind: 'failed', code: 'unexpected' } })) });
  const input = at('bulk-result-evidence') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [new File(['x'], 'invoice.pdf', { type: 'application/pdf' })] });
  Object.defineProperty(input, 'value', { value: '', writable: true });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(host.textContent).toContain('invoice.pdf');
  await press('bulk-submit-packages');
  expect(host.textContent).toContain('invoice.pdf');
  expect(submit).not.toHaveBeenCalled();
  expect(host.querySelectorAll('[data-testid="bulk-result-package"]')).toHaveLength(1);
  expect(at('bulk-formation-stopped')?.textContent).toBe(MESSAGES.en.errors.codes.bulk_upload_outside_selected_company);
  expect(at('bulk-submit-packages')).not.toBeNull();
  // The rows left are still counted, and the refusal of the press itself is told at once.
  expect(host.textContent).toContain('7 rows wait for a package.');
  expect(toast.error).toHaveBeenCalledTimes(1);
});

it('a submit that forms another package and then fails offers a resume, which shows it', async () => {
  const steps = step().mockResolvedValueOnce(formed()).mockRejectedValueOnce(refusal());
  const sent = await send();
  await show('en', { ...sent, formationError: null, packages: sent.packages.map((p) => ({ ...p, outcome: { kind: 'failed', code: 'unexpected' } })) });
  const both = [pkg, { ...pkg, fuelBatchId: 'P-B', subsidiaryId: 'b' }];
  steps.mockResolvedValueOnce(formed({ packages: both, stagedRows: 3 })).mockRejectedValueOnce(new ApiError('x', 500));
  await press('bulk-submit-packages');
  expect(host.querySelectorAll('[data-testid="bulk-result-package"]')).toHaveLength(1);
  steps.mockResolvedValueOnce(formed({ packages: both, formed: 0, stagedRows: 0 }));
  await press('bulk-resume');
  expect(host.querySelectorAll('[data-testid="bulk-result-package"]')).toHaveLength(2);
});

/**
 * A package of a company outside the selected one is not listed, but the upload
 * waits for it: only the API can say that the whole is finished (Codex round 5, F40).
 */
describe.each(['en', 'tr'] as const)('the packages shown are submitted, in %s', (locale) => {
  const text = MESSAGES[locale].bulkFlow.result;
  const read = (unfinished: boolean, status: 'draft' | 'submitted' = 'submitted') => formed({ packages: [{ ...pkg, status }], formed: 0, stagedRows: 0, unfinished });
  const status = () => at('bulk-result-status')?.textContent;
  const opened = async () => {
    const steps = step().mockResolvedValueOnce(read(true, 'draft'));
    const submit = vi.spyOn(BULK_SEND_DEPS, 'submitPackages').mockImplementation(async (ids) => ({ submitted: ids, failed: [] }));
    const attach = [vi.spyOn(BULK_SEND_DEPS, 'uploadToPackage'), vi.spyOn(BULK_SEND_DEPS, 'uploadToPackages')];
    await show(locale, null);
    // The submission reads the packages first, then submits, then asks for the whole upload.
    const submitted = (then: BulkPackagesResultDTO | Error) => {
      steps.mockResolvedValueOnce(read(true, 'draft'));
      if (then instanceof Error) steps.mockRejectedValueOnce(then); else steps.mockResolvedValueOnce(then);
      return press('bulk-submit-packages');
    };
    return { steps, submit, attach, submitted };
  };

  it('one the caller may not read still waits: not finished, by toast or line, and after a refresh too', async () => {
    const { steps, submit, attach, submitted } = await opened();
    await submitted(read(true));
    expect([status(), toast.success.mock.calls.length]).toEqual([text.unfinishedElsewhere, 0]);
    steps.mockResolvedValueOnce(read(true));
    await press('sheet-changed');
    expect(status()).toBe(text.unfinishedElsewhere);
    // Submitted elsewhere since.
    steps.mockResolvedValueOnce(read(false));
    await press('sheet-changed');
    expect(status()).toBe(text.done);
    expect([submit.mock.calls, ...attach.map((a) => a.mock.calls.length)]).toEqual([[[['P-A']]], 0, 0]);
  });

  it('it was the last one: finished, by toast and line', async () => {
    const { steps, submit, submitted } = await opened();
    await submitted(read(false));
    expect([status(), toast.success.mock.calls]).toEqual([text.done, [[text.done]]]);
    expect([submit.mock.calls.length, steps.mock.calls.length]).toEqual([1, 3]);
    expect(at('bulk-resume')).toBeNull();
  });

  it('whether it was cannot be read: not said to be finished, and a resume reads it again', async () => {
    const { steps, submit, submitted } = await opened();
    await submitted(new ApiError('x', 409, 'access_changed'));
    expect([status(), toast.success.mock.calls.length]).toEqual([text.unfinished, 0]);
    expect(at('bulk-formation-stopped')?.textContent).toBe(MESSAGES[locale].errors.codes.access_changed);
    steps.mockResolvedValueOnce(read(false));
    await press('bulk-resume');
    expect([status(), at('bulk-formation-stopped'), submit.mock.calls.length]).toEqual([text.done, null, 1]);
  });
});
