import { describe, expect, it } from 'vitest';
import * as ExcelJS from 'exceljs';
import type { ReportDataset } from '@tonyai/shared-types';
import { cell, complete, policy, SUB } from '../../test/boundary-fixtures';
import { allExcludedBoundary, datasetOf, fireSuppressionDataset, frozenBoundary, fullYear, priced, record, refrigerantDataset, UNCALCULATED } from '../../test/issuance-fixtures';
import { deriveIssuance } from './issuance-gate';
import { buildIssuanceHtml, countedRecords } from './issuance-html';
import { ISSUED_CSV_COLUMNS, ISSUED_TABLES_RENDERER, issuedCsv, issuedWorkbook, issuedTableOptions, type IssuedTablesDocument } from './issuance-tables';

/**
 * An issuance's Excel and CSV (LP4-03 K5): the retained dataset projected as
 * its PDF projects it. What must hold: the three formats count the same
 * records and the same tonnes; every CSV row names its issuance and dataset;
 * a withdrawn row never sums; nothing a person wrote can become a formula; and
 * the same issuance always gives the same rows.
 */

const ISSUANCE_ID = '1550a000-0000-4000-8000-000000000001';
const ISSUED_AT = '2026-10-21T12:00:00.000Z';

function doc(dataset: ReportDataset, over: Partial<IssuedTablesDocument> = {}): IssuedTablesDocument {
  const derived = deriveIssuance(dataset);
  return {
    issuanceId: ISSUANCE_ID, issuedAt: ISSUED_AT, dataset, status: derived.status, gaps: derived.gaps,
    language: 'en', template: 'ghg_protocol_detail', ...over,
  };
}

/** A year with a withdrawal, an uncalculated figure and odd tonnages. */
function mixed(): ReportDataset {
  const records = fullYear().map((r, i) => {
    if (r.id === 'r-03') return { ...r, status: 'voided' as const, voidReason: 'Duplicate of r-02', voidedBy: 'actor-v', voidedAt: '2026-10-01T00:00:00.000Z' };
    if (r.id === 'r-04') return { ...r, calculation: UNCALCULATED };
    return { ...r, calculation: priced(0.1 * (i + 1) + 0.0123) };
  });
  // The withdrawn month re-entered, as D04 asks.
  return datasetOf({ records: [...records, record('r-03b', { periodValue: 'March', calculation: priced(7.25) })] });
}

const csvRows = (csv: string) => {
  const [header, ...rows] = csv.replace(/^\uFEFF/, '').trimEnd().split('\n').map((l) => l.split(','));
  return { header, rows: rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]]))) };
};

describe('the issued CSV', () => {
  it('sums, per scope, to the retained dataset\'s figures — the PDF\'s tiles', () => {
    const dataset = mixed();
    const { rows } = csvRows(issuedCsv(doc(dataset)));
    for (const scope of [1, 2] as const) {
      const disclosed = dataset.scopes[scope - 1].tCo2e;
      const summed = rows
        .filter((r) => r.row_kind === 'counted' && r.scope === String(scope) && r.tco2e !== 'Not calculated')
        .reduce((sum, r) => sum + Number(r.tco2e), 0);
      expect(summed).toBeCloseTo(disclosed ?? 0, 9);
    }
    // Exactly the counted ids — the PDF's ledger — and the withdrawal on its own row.
    const counted = rows.filter((r) => r.row_kind === 'counted').map((r) => r.record_id);
    expect(counted).toEqual(countedRecords(dataset).map((r) => r.id));
    expect(rows.filter((r) => r.row_kind === 'withdrawn').map((r) => r.record_id)).toEqual(['r-03']);
  });

  it('carries the issuance, the dataset and its fingerprint on every row', () => {
    const dataset = mixed();
    const { header, rows } = csvRows(issuedCsv(doc(dataset)));
    expect(header).toEqual([...ISSUED_CSV_COLUMNS]);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r).toMatchObject({
        issuance_id: ISSUANCE_ID, dataset_id: dataset.datasetId,
        dataset_fingerprint: `sha256:${dataset.fingerprint.hex}`, issuance_status: 'partial',
      });
    }
  });

  it('never sums a withdrawn row: its aggregatable cells read Withdrawn, its values move to voided_*', () => {
    const { rows } = csvRows(issuedCsv(doc(mixed())));
    const withdrawn = rows.find((r) => r.row_kind === 'withdrawn')!;
    expect(withdrawn).toMatchObject({ tco2e: 'Withdrawn', activity_value: 'Withdrawn', voided_activity_value: '100', void_reason: 'Duplicate of r-02' });
    expect(withdrawn.voided_tco2e).toBe('1');
    expect(rows.find((r) => r.record_id === 'r-04')!.tco2e).toBe('Not calculated');
    // The ids behind the names, last (architect P3-3).
    expect(withdrawn).toMatchObject({ subsidiary_id: SUB, location_id: 'site-1' });
    expect(rows.find((r) => r.record_id === 'r-01')).toMatchObject({ subsidiary_id: SUB, location_id: 'site-1' });
    expect(rows.find((r) => r.record_id === 'g-Q1')).toMatchObject({ subsidiary_id: SUB, location_id: '' });
  });

  it('neutralises what a person wrote: a formula lead never reaches a cell raw', () => {
    const records = fullYear().map((r) => (r.id === 'r-05'
      ? { ...r, status: 'voided' as const, voidReason: '=HYPERLINK("https://example.invalid","x")', voidedAt: ISSUED_AT }
      : r));
    const csv = issuedCsv(doc(datasetOf({ records })));
    expect(csv).not.toMatch(/(^|,)=HYPERLINK/m);
    expect(csv).toContain("'=HYPERLINK");
  });


  it('names its issuance, dataset, fingerprint and status even with no ledger row — never a summable figure (Codex B9 P2-2)', () => {
    const excluded = allExcludedBoundary();
    const excludedV1 = datasetOf({ boundary: excluded, records: [] });
    const excludedV2 = datasetOf({ boundary: { ...excluded, version: 2 }, records: [] });
    const emptyExtract = datasetOf({ selection: { scope: 2 }, records: [] });
    const files = [
      issuedCsv(doc(excludedV1)),
      issuedCsv(doc(excludedV2, { issuanceId: '1550a000-0000-4000-8000-000000000002' })),
      issuedCsv(doc(emptyExtract, { issuanceId: '1550a000-0000-4000-8000-000000000003' })),
    ];
    expect(new Set(files).size).toBe(3);
    const expected = [
      [excludedV1, ISSUANCE_ID, 'partial'],
      [excludedV2, '1550a000-0000-4000-8000-000000000002', 'partial'],
      [emptyExtract, '1550a000-0000-4000-8000-000000000003', 'partial'],
    ] as const;
    files.forEach((csv, i) => {
      const [dataset, issuanceId, status] = expected[i];
      expect(deriveIssuance(dataset).status).toBe(status);
      const { rows } = csvRows(csv);
      expect(rows.map(r => r.row_kind)).toEqual(i === 2 ? ['issuance', 'no_approved_data'] : ['issuance']);
      expect(rows[0]).toMatchObject({
        issuance_id: issuanceId, dataset_id: dataset.datasetId, dataset_fingerprint: `sha256:${dataset.fingerprint.hex}`,
        issuance_status: status, row_kind: 'issuance', record_id: '', tco2e: '', activity_value: '', voided_tco2e: '',
      });
    });
  });

  it('opens every file with its issuance row, the ledger after it', () => {
    const { rows } = csvRows(issuedCsv(doc(mixed())));
    expect(rows[0].row_kind).toBe('issuance');
    expect(rows.slice(1).every((r) => r.row_kind === 'counted' || r.row_kind === 'withdrawn')).toBe(true);
    expect(rows.filter((r) => r.row_kind === 'issuance')).toHaveLength(1);
  });

  it('is the same file every time for the same issuance', () => {
    const dataset = mixed();
    expect(issuedCsv(doc(dataset))).toBe(issuedCsv(doc(dataset)));
    expect(issuedCsv(doc(dataset)).charCodeAt(0)).toBe(0xfeff);
  });
});

describe('the issued workbook', () => {
  async function load(d: IssuedTablesDocument) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await issuedWorkbook(d)) as unknown as ArrayBuffer);
    return wb;
  }
  const rowsOf = (sheet: ExcelJS.Worksheet) => {
    const out: unknown[][] = [];
    sheet.eachRow((row) => out.push((row.values as unknown[]).slice(1)));
    return out;
  };

  it('prints the dataset\'s scope figures as numbers and counts the PDF\'s records', async () => {
    const dataset = mixed();
    const wb = await load(doc(dataset));
    expect(wb.worksheets.map((s) => s.name)).toEqual(['Summary', 'Gaps', 'Counted records', 'Exclusions', 'Withdrawn records']);
    const summary = rowsOf(wb.getWorksheet('Summary')!);
    const scope1 = summary.find((r) => r[0] === 'Scope 1')!;
    const scope2 = summary.find((r) => r[0] === 'Scope 2 (location-based)')!;
    expect(summary).toContainEqual(['', 'No market-based result']);
    expect(scope1[1]).toBeCloseTo(dataset.scopes[0].tCo2e!, 9);
    expect(scope2[1]).toBeCloseTo(dataset.scopes[1].tCo2e!, 9);
    expect(typeof scope2[1]).toBe('number');
    const ledger = rowsOf(wb.getWorksheet('Counted records')!).slice(1);
    expect(ledger.map((r) => r[0])).toEqual(countedRecords(dataset).map((r) => r.id));
    const numeric = ledger.map((r) => r[8]).filter((v): v is number => typeof v === 'number');
    expect(numeric.reduce((a, b) => a + b, 0)).toBeCloseTo((dataset.scopes[0].tCo2e ?? 0) + (dataset.scopes[1].tCo2e ?? 0), 9);
  });

  it.each([
    ['en', '35 kg released from the refill', '36 kg released'],
    ['tr', '35 kg dolum, salınan miktardır', '36 kg salım'],
  ] as const)('%s localizes workbook inputs and keeps the CSV in English', async (language, marked, unmarked) => {
    const dataset = refrigerantDataset();
    const document = doc(dataset, { language });
    const wb = await load(document);
    const allCells = wb.worksheets.flatMap((sheet) => rowsOf(sheet).flat()).join('\n');
    expect(allCells).toContain(marked);
    expect(allCells).toContain(unmarked);
    const csv = issuedCsv(document);
    expect(csvRows(csv).header).toEqual([...ISSUED_CSV_COLUMNS]);
    expect(csv).toContain('35 kg released from the refill');
    expect(csv).toContain('36 kg released');
  });

  // UAT round 4, BUG-12: the workbook names the category in its language; the
  // CSV in English, with the option's stored token; a dry powder record is 0.
  it.each([
    ['en', 'Fire Suppression', 'Refrigerants', 'Dry powder / foam / water (no greenhouse gas)', 'Fuel or gas'],
    ['tr', 'Yangın söndürme', 'Soğutucu akışkanlar', 'Kuru toz / köpük / su (sera gazı içermez)', 'Yakıt veya gaz'],
  ] as const)('%s lists Fire Suppression records under their own category with their gas, the zero as 0', async (language, fire, refrigerants, dry, gasColumn) => {
    const dataset = fireSuppressionDataset();
    const document = doc(dataset, { language });
    const ledger = rowsOf((await load(document)).worksheets.find((w) => rowsOf(w).some((r) => r[0] === 'fire-dry-powder'))!);
    const byId = (id: string) => ledger.find((r) => r[0] === id)!;
    expect(byId('fire-dry-powder')).toContain(fire);
    expect(byId('fire-co2')).toContain(fire);
    expect(byId('refrigerant-r410a')).toContain(refrigerants);
    expect(byId('fire-dry-powder')).toContain(0);
    // The gas in a trailing column, so no earlier column moves.
    const header = ledger.find((r) => r.includes(gasColumn))!;
    expect(header[header.length - 1]).toBe(gasColumn);
    expect(byId('fire-dry-powder')[header.indexOf(gasColumn)]).toBe(dry);
    expect(byId('refrigerant-r410a')[header.indexOf(gasColumn)]).toBe('R-410A');
    const { rows } = csvRows(issuedCsv(document));
    const csvRow = (id: string) => rows.find((r) => r.record_id === id)!;
    expect(csvRow('fire-dry-powder')).toMatchObject({ category: 'Fire Suppression', activity_type: 'dry_powder_or_foam' });
    expect(Number(csvRow('fire-dry-powder').tco2e)).toBe(0);
    expect(csvRow('fire-co2').category).toBe('Fire Suppression');
    expect(csvRow('refrigerant-r410a').category).toBe('Refrigerants');
  });

  it('names a withdrawn record\'s gas in the withdrawn sheet\'s trailing column (PR #360 re-review)', async () => {
    const base = fireSuppressionDataset();
    const records = base.records.map((r) => (r.id === 'fire-dry-powder'
      ? { ...r, status: 'voided' as const, voidedBy: 'actor-voided', voidedAt: '2026-10-15T00:00:00.000Z', voidReason: 'Entered twice' }
      : r));
    const wb = await load(doc(datasetOf({ boundary: base.boundary, records }), { language: 'tr' }));
    const sheet = wb.worksheets.find((ws) => rowsOf(ws).some((r) => r[0] === 'fire-dry-powder' && r.includes('Entered twice')))!;
    const [header, ...rows] = rowsOf(sheet);
    expect(header[header.length - 1]).toBe('Yakıt veya gaz');
    expect(rows.find((r) => r[0] === 'fire-dry-powder')![header.indexOf('Yakıt veya gaz')]).toBe('Kuru toz / köpük / su (sera gazı içermez)');
  });

  it('shows the captured year lock and exclusion explanation in a current workbook', async () => {
    const dataset = datasetOf();
    const subsidiaryId = dataset.resolvedSubsidiaryIds[0]!;
    const workbook = await load(doc({ ...dataset, schemaVersion: 6, yearClosure: {
      id: 'closure', organisationId: dataset.organisationId, reportingYear: dataset.context.year,
      closedAt: dataset.capturedAt, exclusions: [{ subsidiaryId, category: 'Fuel', reason: 'Recorded at closure' }],
    } }));
    expect(rowsOf(workbook.getWorksheet('Summary')!).flat()).toContain('Reporting year closed at capture');
    expect(workbook.worksheets.flatMap(sheet => rowsOf(sheet).flat()).filter(value => value === 'Recorded at closure')).toHaveLength(1);
  });

  it('names its issuance, dataset, fingerprint and renderer, and says Scope 3 is not covered', async () => {
    const dataset = mixed();
    const summary = rowsOf((await load(doc(dataset))).getWorksheet('Summary')!);
    expect(summary).toContainEqual(['Issuance', ISSUANCE_ID]);
    expect(summary).toContainEqual(['Dataset', dataset.datasetId]);
    expect(summary).toContainEqual(['Dataset schema version', dataset.schemaVersion]);
    expect(summary).toContainEqual(['Dataset fingerprint', `sha256:${dataset.fingerprint.hex}`, 'tonyai-report-dataset-v1']);
    expect(ISSUED_TABLES_RENDERER).toBe('tonyai-issuance-tables-v12');
    expect(summary).toContainEqual(['Tables renderer', ISSUED_TABLES_RENDERER]);
    expect(summary).not.toContainEqual(['Scope 3', 'Scope 3 is not covered by this inventory.']);
  });

  it.each(['tr', 'en'] as const)('%s methods use captured publications and omit dates unavailable to older datasets', async (language) => {
    for (const schemaVersion of [1, 2, 3, 4, 5, 6, 7] as const) {
      const dataset = datasetOf({ schemaVersion });
      const releases = dataset.provenance.releases;
      expect(releases.length).toBeGreaterThan(0);
      const document = doc(dataset, { language, includeMethodologyNotes: true });
      const workbook = await load(document);
      expect(rowsOf(workbook.worksheets[0])).toContainEqual([language === 'en' ? 'Dataset schema version' : 'Veri seti şema sürümü', schemaVersion]);
      const methods = rowsOf(workbook.worksheets.at(-1)!);
      const pdf = buildIssuanceHtml({ ...document, options: { includeMethodologyNotes: true, includeEvidenceSummary: false } });
      for (const release of releases) {
        const seal = schemaVersion === 7 ? release.sealedAt!.slice(0, 10) : '';
        expect(methods).toContainEqual([release.publication.publisher, release.publication.title, release.publication.edition, seal]);
        expect(pdf).toContain(`<td>${release.publication.edition}</td><td>${seal}</td>`);
      }
    }
  });

  it.each([
    ['en', 'Fuel', 'Other fuels'], ['tr', 'Yakıt', 'Diğer yakıtlar'],
  ] as const)('preserves the original fuel label in retained %s workbooks', async (language, previous, current) => {
    const boundary = frozenBoundary({ ...complete(), sites: [], sources: [],
      policies: [policy('Fuel', 'company')], cells: [cell(null, 'Fuel')] });
    const dataset = datasetOf({ boundary, records: [record('stationary', {
      locationId: null, category: 'Fuel', scope: 1, reportingPeriod: 'annual', periodValue: 'Annual',
    })] });
    for (const [version, expected] of [[11, previous], [12, language === 'en' ? 'Stationary combustion' : 'Sabit yanma'], [14, current]] as const) {
      const document = doc(dataset, { language, ...issuedTableOptions(`tonyai-issuance-pdf-v${version}`) });
      const rows = (await load(document)).worksheets.flatMap(rowsOf);
      expect(rows.find(r => r[0] === 'stationary')).toContain(expected);
      expect(csvRows(issuedCsv(document)).rows.find(r => r.record_id === 'stationary')?.category).toBe('Fuel');
    }
  });

  it('retains a submitted record in partial output and identifies it as a gap in both languages', async () => {
    const records = fullYear().map(r => r.id === 'r-03' ? { ...r, status: 'submitted' as const } : r);
    const dataset = datasetOf({ records, schemaVersion: 7 });
    for (const language of ['en', 'tr'] as const) {
      const document = doc(dataset, { language });
      expect(document.status).toBe('partial');
      expect(document.gaps).toContainEqual(expect.objectContaining({ code: 'unapproved_record', recordIds: ['r-03'] }));
      expect(csvRows(issuedCsv(document)).rows.find(r => r.record_id === 'r-03')).toMatchObject({ row_kind: 'counted', status: 'submitted' });
      expect((await load(document)).worksheets.flatMap(rowsOf).some(r => r[0] === 'r-03')).toBe(true);
    }
  });

  it('keeps pending rows outside the selected boundary out of the pending ledger', () => {
    const records = [record('outside', { status: 'submitted' })];
    for (const dataset of [
      datasetOf({ boundary: allExcludedBoundary(), records }),
      datasetOf({ selection: { scope: 1 }, records }),
    ]) {
      expect(csvRows(issuedCsv(doc(dataset))).rows.some(r => r.row_kind === 'pending_approval')).toBe(false);
    }
  });

  it('localises a pending-only capture in both Turkish PDF templates and Excel', async () => {
    const dataset = datasetOf({ records: [record('pending', { status: 'submitted' })] });
    for (const template of ['executive_summary', 'ghg_protocol_detail'] as const) {
      const document = doc(dataset, { language: 'tr', template });
      const html = buildIssuanceHtml({ ...document, options: { includeMethodologyNotes: false, includeEvidenceSummary: false } });
      for (const label of ['Onaylanmış veri yok', 'Onay bekleyen kayıtlar', 'Ocak', 'Elektrik']) expect(html).toContain(label);
      const wb = await load(document);
      expect(rowsOf(wb.getWorksheet('Onay bekleyen kayıtlar')!)[1]).toContain('pending');
    }
  });

  it.each([80, 0, null])('keeps pending emissions separate from an approved total of %s', async (approved) => {
    const records = [record('pending', { status: 'under_review', calculation: priced(20) })];
    if (approved !== null) records.push(record('accepted', { status: 'locked', periodValue: 'February', calculation: priced(approved) }));
    const dataset = datasetOf({ records });
    const document = doc(dataset);
    expect(document.status).toBe('partial');
    expect(document.gaps).toContainEqual(expect.objectContaining({ code: 'unapproved_record', recordIds: ['pending'] }));
    expect(dataset.scopes[1].tCo2e).toBe(approved);
    const text = issuedCsv(document);
    const widths = text.trimEnd().split('\n').map(line => line.split(',').length);
    expect(new Set(widths).size).toBe(1);
    const csv = csvRows(text).rows;
    expect(csv.find(r => r.record_id === 'pending')).toMatchObject({ row_kind: 'pending_approval', tco2e: '', status: 'under_review' });
    expect(csv.filter(r => r.row_kind === 'no_approved_data').map(r => r.status)).toEqual(approved === null ? ['No approved data'] : []);
    expect(csv.filter(r => r.row_kind === 'counted').map(r => Number(r.tco2e))).toEqual(approved === null ? [] : [approved]);
    const workbook = await load(document);
    expect(rowsOf(workbook.getWorksheet('Awaiting approval')!)[1]).toContain('pending');
    expect(rowsOf(workbook.getWorksheet('Summary')!).find(r => r[0] === 'Scope 2 (location-based)')![1]).toBe(approved ?? 'No approved data');
    const html = buildIssuanceHtml({ ...document, options: { includeMethodologyNotes: false, includeEvidenceSummary: false } });
    expect(html).toContain('Awaiting approval');
    expect(html).toContain('January');
  });

  it('selects the table generation by the historical PDF version', () => {
    expect([10, 11, 12, 13, 14].map((version) => issuedTableOptions(`tonyai-issuance-pdf-v${version} (Chromium)`))).toEqual([
      { legacyTables: true, legacyFuelLabel: true, previousCategoryLabels: true },
      { legacyTables: false, legacyFuelLabel: true, previousCategoryLabels: true },
      { legacyTables: false, legacyFuelLabel: false, previousCategoryLabels: true },
      { legacyTables: false, legacyFuelLabel: false, previousCategoryLabels: true },
      { legacyTables: false, legacyFuelLabel: false, previousCategoryLabels: false },
    ]);
  });

  it('retains the previous table headings and disclosure when downloading an older issuance', async () => {
    const before = doc(mixed(), { legacyTables: true });
    expect(csvRows(issuedCsv(before)).header).toContain('factor_standing');
    const summary = rowsOf((await load(before)).getWorksheet('Summary')!);
    expect(summary).toContainEqual(['Tables renderer', 'tonyai-issuance-tables-v8']);
    expect(summary).toContainEqual(['Scope 3', 'Scope 3 is not covered by this inventory.']);
  });

  it('carries the issuance\'s clock, never the request\'s (QA M17)', async () => {
    const wb = await load(doc(mixed()));
    expect(wb.created.toISOString()).toBe(ISSUED_AT);
    expect(wb.modified.toISOString()).toBe(ISSUED_AT);
  });

  it('reads an extract\'s unselected scope as the PDF does, never as 0', async () => {
    const dataset = datasetOf({ selection: { scope: 2 } });
    const summary = rowsOf((await load(doc(dataset))).getWorksheet('Summary')!);
    expect(summary.find((r) => r[0] === 'Scope 1')![1]).toBe('Not in this extract');
    expect(buildIssuanceHtml({ ...doc(dataset), options: { includeMethodologyNotes: false, includeEvidenceSummary: false } }))
      .toContain('Not in this extract');
  });

  it('follows the issuance\'s language, its figures still numbers', async () => {
    const dataset = mixed();
    const wb = await load(doc(dataset, { language: 'tr' }));
    expect(wb.worksheets.map((s) => s.name)).toEqual(['Özet', 'Eksikler', 'Sayılan kayıtlar', 'Hariç tutulanlar', 'Geri çekilen kayıtlar']);
    const summary = rowsOf(wb.getWorksheet('Özet')!);
    expect(summary.find((r) => r[0] === 'Kapsam 2 (konum bazlı)')![1]).toBeCloseTo(dataset.scopes[1].tCo2e!, 9);
    const ledger = rowsOf(wb.getWorksheet('Sayılan kayıtlar')!);
    expect(ledger.some((r) => r[2] === 'Elektrik' && r[4] === 'Ocak')).toBe(true);
    expect(ledger.some((r) => r[2] === 'Doğal gaz' && r[4] === '1. çeyrek')).toBe(true);
  });

  it('lists each gap of a partial issuance with its entity, and the boundary\'s exclusions', async () => {
    const dataset = datasetOf({ boundary: frozenBoundary(complete(), 'unconfirmed'), records: [record('r-01')] });
    const d = doc(dataset);
    expect(d.status).toBe('partial');
    const wb = await load(d);
    const gaps = rowsOf(wb.getWorksheet('Gaps')!).slice(1);
    expect(gaps).toHaveLength(d.gaps.length);
    expect(gaps.some((g) => String(g[0]).startsWith('Coverage gap: Reporting year is open'))).toBe(true);
    expect(rowsOf(wb.getWorksheet('Exclusions')!).length).toBeGreaterThan(1);
    expect(JSON.stringify(rowsOf(wb.getWorksheet('Exclusions')!))).toContain('Company sub-a');
    void SUB;
  });
});

describe('calculation inputs and Scope 2\'s method in the issued tables and PDF (LP4-02 PR5)', () => {
  // A V3 snapshot carrying the inputs the engine recorded; a display fixture.
  const withInputs = (): ReportDataset => datasetOf({
    records: fullYear().map((r) => (r.id === fullYear()[0].id ? {
      ...r,
      calculation: {
        ...priced(1), snapshotSchema: 3, parameterRows: [],
        parameters: [
          { name: 'billedGcvKcalPerSm3', value: 9349.174, origin: 'user' },
          { name: 'ncvKcalPerSm3', value: 8078.6702, origin: 'derived' },
        ],
        refrigerantTerms: [
          { equipmentType: 'split_air_conditioner', leakRateChoice: 'alternative', capacityKg: 10, leakRate: 0.1, leakedKg: 1, refillKg: 0.5 },
          // A refill below a gram, as an SF6 breaker takes: printed as entered, never 0.
          { equipmentType: 'transformer_breaker', leakRateChoice: 'default', capacityKg: 0, leakRate: 0.0001, leakedKg: 0, refillKg: 0.00049 },
        ],
      } as never,
    } : r)),
  });
  const first = fullYear()[0].id;
  const EN = 'billed GCV 9,349.174 kcal/Sm³; NCV 8,078.67 kcal/Sm³ (derived from the billed GCV); '
    + 'split air conditioner: 10 kg × 10% + 0.5 kg refilled = 1.5 kg released; '
    + 'transformer or circuit breaker: 0 kg × 0.01% + 0.00049 kg refilled = 0.00049 kg released';

  it('prints the inputs in English in the CSV, and the market-based statement on Scope 2 rows only', () => {
    for (const language of ['en', 'tr'] as const) {
      const csv = issuedCsv(doc(withInputs(), { language })).replace(/^\uFEFF/, '').trimEnd().split('\n');
      const header = csv[0].split(',');
      expect(header.slice(-2)).toEqual(['calculation_inputs', 'scope2_market_based']);
      const line = csv.find((l) => l.includes(`,${first},`))!;
      expect(line).toContain(`"${EN}"`);
      for (const l of csv.slice(1)) {
        const scope = l.includes(',counted,') || l.includes(',withdrawn,') ? l.split(',')[header.indexOf('scope')] : null;
        if (scope === '2') expect(l.endsWith(',No market-based result')).toBe(true);
        if (scope === '1') expect(l.endsWith(',')).toBe(true);
      }
    }
  });

  it('prints the inputs on the ledger sheet in the issuance\'s language', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await issuedWorkbook(doc(withInputs(), { language: 'tr' }))) as unknown as ArrayBuffer);
    const ledger: unknown[][] = [];
    wb.worksheets.find((s) => s.name !== 'Summary' && JSON.stringify((s.getRow(1).values as unknown[])).includes('Hesaplama girdileri'))!
      .eachRow((row) => ledger.push((row.values as unknown[]).slice(1)));
    const row = ledger.find((r) => r[0] === first)!;
    // By its header: the gas column follows it since UAT round 4 (BUG-12 review).
    const inputs = String(row[ledger[0].indexOf('Hesaplama girdileri')]);
    expect(inputs).toContain('AID 8.078,67 kcal/Sm³');
    expect(inputs).toContain('split / ofis klima: 10 kg × %10');
    expect(inputs).toContain('transformatör kesici: 0 kg × %0,01 + 0,00049 kg dolum = 0,00049 kg salım');
  });

  it('prints the inputs under the quantity in the PDF, escaped once', () => {
    const page = buildIssuanceHtml({ ...doc(withInputs()), options: { includeMethodologyNotes: false, includeEvidenceSummary: false } });
    expect(page).toContain(`<br><span class="note">${EN}</span>`);
    expect(page).not.toContain('&amp;');
    expect(page).toContain('No market-based result');
  });
});
