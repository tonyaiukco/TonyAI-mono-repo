// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/lib/api';
import type { HeldPackageEvidence } from '@/lib/bulk-flow-view';
import type { BulkPackagesResultDTO } from '@/lib/types';
import { MESSAGES } from '@/messages';
import { BulkUploadBox } from './bulk-upload-box';
import { BULK_SEND_DEPS } from './deps';

/**
 * The documents chosen in the preview, when the rows are stored and the
 * formation after them stops: they were attached to nothing, so the resume
 * still holds them (Codex round 5, F41). The steps are buttons here; the send,
 * the resume and the submission are the screen's own.
 */
const next = vi.hoisted(() => (id: string) => ({ onNext }: { onNext: () => void }) => <button data-testid={id} onClick={onNext} />);
vi.mock('./use-bulk-entities', () => ({ useBulkEntities: () => ({ companies: [], locations: [], loaded: true, nameOf: (id: string) => id }) }));
vi.mock('./recent-uploads', () => ({ RecentUploads: ({ onResume }: { onResume: (id: string) => void }) => <button data-testid="resume-other" onClick={() => onResume('other')} /> }));
vi.mock('./saved-mappings', () => ({ SavedMappings: () => null }));
vi.mock('./upload-summary', () => ({ UploadSummary: () => null }));
vi.mock('@/components/fuel-packages/package-sheet', () => ({ PackageSheet: () => null }));
vi.mock('./step-file', () => ({
  StepFile: ({ onUploaded, onNext }: { onUploaded: (upload: unknown) => void; onNext: () => void }) => (
    <><button data-testid="file" onClick={() => onUploaded(upload)} /><button data-testid="to-columns" onClick={onNext} /></>
  ),
}));
vi.mock('./step-columns', () => ({ StepColumns: next('to-values') }));
vi.mock('./step-values', () => ({ StepValues: next('to-preview') }));
vi.mock('./step-preview', async (original) => ({
  ...(await original<typeof import('./step-preview')>()),
  StepPreview: ({ onHeld, onSend }: { onHeld: (held: HeldPackageEvidence<File>) => void; onSend: () => void }) => (
    <><button data-testid="choose" onClick={() => onHeld(chosen)} /><button data-testid="send" onClick={onSend} /></>
  ),
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
Element.prototype.scrollIntoView = () => undefined;

const UPLOAD = 'upload';
const sheet = { name: 'Sheet1', index: 0, worksheet: true };
const upload = {
  id: UPLOAD, category: 'Mobile Combustion', state: 'draft', fileName: 'sales.xlsx', fileType: 'xlsx', sizeBytes: 1, uploadedBy: 'u', createdAt: '2026-12-01T09:00:00.000Z', mine: true, existingDraft: false,
  file: { sheets: [sheet], sheet, detectedHeaderRow: 1, headerRow: 1, headerCandidates: [], columns: [], dataRows: 2 },
};
const [A, B] = ['a', 'b'];
const file = (name: string) => new File([name], name, { type: 'application/pdf' });
const chosen: HeldPackageEvidence<File> = { byPackage: { [A!]: [file('a.pdf')], [B!]: [file('b.pdf')] }, all: [file('statement.pdf')] };
const pkg = (id: string, status: 'draft' | 'submitted' = 'draft') => ({ fuelBatchId: `P-${id}`, subsidiaryId: id, locationId: null, status, rows: 1, quantity: '10' });
const formation = (packages: ReturnType<typeof pkg>[], extra: Partial<BulkPackagesResultDTO> = {}): BulkPackagesResultDTO => ({
  uploadId: UPLOAD, packages, formed: 0, outsideAccess: { rows: 0, quantity: '0' }, refused: [], stagedRows: 0, unfinished: true, ...extra,
});

let host: HTMLElement;
let root: Root;
const at = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = (id: string) => act(async () => { at(id)!.click(); });
/** What was attached and submitted, in order: the package or packages, and the file. */
const done: unknown[] = [];

/** The four steps to a send that stored its rows; `first` is the formation it answers with. */
async function sent(first: BulkPackagesResultDTO | null) {
  vi.spyOn(BULK_SEND_DEPS, 'send').mockResolvedValue({ formation: first } as never);
  await act(async () => root.render(
    <IntlProvider locale="en" timeZone="UTC" messages={MESSAGES.en}>
      <BulkUploadBox category="Mobile Combustion" user={null} />
    </IntlProvider>,
  ));
  for (const id of ['file', 'to-columns', 'to-values', 'to-preview', 'choose', 'send']) await press(id);
  expect(at('bulk-packages-panel')).not.toBeNull();
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(api, 'bulkUploadColumns').mockResolvedValue({ uploadId: UPLOAD, savedColumnSet: false, columns: [], fields: [{ key: 'entity', kind: 'required', type: 'entity', fileValue: true, column: 1, source: 'known_header' }] } as never);
  vi.spyOn(api, 'bulkUploadValues').mockResolvedValue({ uploadId: UPLOAD, entities: [], entityValues: [], fuelValues: [], usageValues: [], allowed: { fuels: [], usages: [] } } as never);
  vi.spyOn(api, 'previewBulkUpload').mockResolvedValue({ uploadId: UPLOAD, previewToken: 't', packages: [] } as never);
  vi.spyOn(BULK_SEND_DEPS, 'uploadToPackage').mockImplementation(async (id, f) => void done.push([id, f.name]));
  vi.spyOn(BULK_SEND_DEPS, 'uploadToPackages').mockImplementation(async (ids, f) => { done.push([ids, f.name]); return { attached: ids.map((fuelBatchId) => ({ fuelBatchId, evidenceId: 'e' })), failed: [] } as never; });
  vi.spyOn(BULK_SEND_DEPS, 'submitPackages').mockImplementation(async (ids) => { done.push(['submit', ids]); return { submitted: ids, failed: [] }; });
  done.length = 0;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('formation stops at the send and once more: the documents chosen in the preview are attached and submitted once, after the resume', async () => {
  const steps = vi.spyOn(BULK_SEND_DEPS, 'formPackages').mockRejectedValueOnce(new ApiError('x', 503));
  await sent(null);
  expect(done).toEqual([]);
  steps.mockResolvedValueOnce(formation([pkg('a'), pkg('b')], { formed: 2 }));
  await press('bulk-resume');
  // Shown for the person to send: a resume submits nothing by itself.
  for (const name of ['a.pdf', 'b.pdf', 'statement.pdf']) expect(host.textContent).toContain(name);
  expect(done).toEqual([]);
  steps.mockResolvedValueOnce(formation([pkg('a'), pkg('b')])).mockResolvedValueOnce(formation([pkg('a', 'submitted'), pkg('b', 'submitted')], { unfinished: false }));
  await press('bulk-submit-packages');
  expect(done).toEqual([[['P-a', 'P-b'], 'statement.pdf'], ['P-a', 'a.pdf'], ['P-b', 'b.pdf'], ['submit', ['P-a', 'P-b']]]);
  expect(at('bulk-result-status')?.textContent).toBe(MESSAGES.en.bulkFlow.result.done);
});

it('one company\'s package is formed and submitted, the other\'s is refused: the other\'s document and the one for all are still held', async () => {
  const refused = [{ subsidiaryId: B!, locationId: null, rows: 1, code: 'period_locked' }];
  const steps = vi.spyOn(BULK_SEND_DEPS, 'formPackages').mockResolvedValueOnce(formation([pkg('a')], { stagedRows: 1, refused }));
  await sent(formation([pkg('a')], { formed: 1, stagedRows: 1, refused }));
  expect(done).toEqual([[['P-a'], 'statement.pdf'], ['P-a', 'a.pdf'], ['submit', ['P-a']]]);
  done.length = 0;
  // The month opened: another step forms it, and its document is still there.
  steps.mockReset().mockResolvedValue(formation([pkg('a', 'submitted'), pkg('b')], { formed: 1 }));
  vi.spyOn(api, 'releaseBulkUploadEntity').mockResolvedValue({ uploadId: UPLOAD, released: { rows: 0, quantity: '0' }, unfinished: true });
  await press('bulk-release');
  await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')].at(-1)!.click(); });
  for (const name of ['b.pdf', 'statement.pdf']) expect(host.textContent).toContain(name);
  expect(host.textContent).not.toContain('a.pdf');
  await press('bulk-submit-packages');
  expect(done).toEqual([[['P-b'], 'statement.pdf'], ['P-b', 'b.pdf'], ['submit', ['P-b']]]);
});

it('a package submitted on the panel while another company\'s rows wait: the documents for the other are still held', async () => {
  const waits = { stagedRows: 1, refused: [{ subsidiaryId: B!, locationId: null, rows: 1, code: 'period_locked' }] };
  const steps = vi.spyOn(BULK_SEND_DEPS, 'formPackages').mockRejectedValueOnce(new ApiError('x', 503));
  await sent(null);
  steps.mockResolvedValueOnce(formation([pkg('a')], waits));
  await press('bulk-resume');
  steps.mockResolvedValueOnce(formation([pkg('a')], waits));
  await press('bulk-submit-packages');
  expect(done).toEqual([[['P-a'], 'statement.pdf'], ['P-a', 'a.pdf'], ['submit', ['P-a']]]);
  done.length = 0;
  steps.mockResolvedValue(formation([pkg('a', 'submitted'), pkg('b')]));
  vi.spyOn(api, 'releaseBulkUploadEntity').mockResolvedValue({ uploadId: UPLOAD, released: { rows: 0, quantity: '0' }, unfinished: true });
  await press('bulk-release');
  await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')].at(-1)!.click(); });
  await press('bulk-submit-packages');
  expect(done).toEqual([[['P-b'], 'statement.pdf'], ['P-b', 'b.pdf'], ['submit', ['P-b']]]);
});

it('a submission refused after its documents were attached: another press attaches neither again, while rows wait', async () => {
  const waits = { stagedRows: 1, refused: [{ subsidiaryId: B!, locationId: null, rows: 1, code: 'period_locked' }] };
  const steps = vi.spyOn(BULK_SEND_DEPS, 'formPackages').mockRejectedValueOnce(new ApiError('x', 503));
  await sent(null);
  steps.mockResolvedValue(formation([pkg('a')], waits));
  await press('bulk-resume');
  vi.mocked(BULK_SEND_DEPS.submitPackages).mockResolvedValueOnce({ submitted: [], failed: [{ batchId: 'P-a', code: 'period_locked' }] } as never);
  await press('bulk-submit-packages');
  expect(done).toEqual([[['P-a'], 'statement.pdf'], ['P-a', 'a.pdf']]);
  // Twice: what took the document before this submission is remembered too.
  vi.mocked(BULK_SEND_DEPS.submitPackages).mockResolvedValueOnce({ submitted: [], failed: [{ batchId: 'P-a', code: 'period_locked' }] } as never);
  await press('bulk-submit-packages');
  await press('bulk-submit-packages');
  expect(done).toEqual([[['P-a'], 'statement.pdf'], ['P-a', 'a.pdf'], ['submit', ['P-a']]]);
});

it('one package alone to take the document chosen for all: it is shown before it is sent', async () => {
  const steps = vi.spyOn(BULK_SEND_DEPS, 'formPackages').mockRejectedValueOnce(new ApiError('x', 503));
  await sent(null);
  steps.mockResolvedValue(formation([pkg('a')]));
  await press('bulk-resume');
  expect(host.textContent).toContain('statement.pdf');
  await press('bulk-submit-packages');
  expect(done.slice(0, 2)).toEqual([[['P-a'], 'statement.pdf'], ['P-a', 'a.pdf']]);
  expect(host.textContent).not.toContain('statement.pdf');
});

it('another upload opened from the list holds none of them', async () => {
  const steps = vi.spyOn(BULK_SEND_DEPS, 'formPackages').mockRejectedValueOnce(new ApiError('x', 503));
  await sent(null);
  steps.mockResolvedValue(formation([pkg('a'), pkg('b')]));
  await press('resume-other');
  expect(host.querySelectorAll('[data-testid="bulk-result-package"]')).toHaveLength(2);
  expect(host.textContent).not.toContain('.pdf');
});
