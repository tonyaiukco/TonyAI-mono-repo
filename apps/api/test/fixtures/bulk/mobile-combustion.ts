import ExcelJS from 'exceljs';

/**
 * Synthetic Mobile Combustion card exports for the bulk upload's integration
 * specs (phase3 design D9–D11, task 9.9), shaped like the files the product
 * meets: a title and a period line above a Turkish header row, columns the
 * upload never maps (card number, station, unit price, amount), plates
 * written with and without spaces, Turkish-format quantity text, a not-fuel
 * product (ÜRE, AdBlue), a brand no rule recognises (V-Power), a unit number
 * that is no road plate, and a closing TOPLAM row. Every company name, plate,
 * card number and sale id is made up; nothing comes from a real provider file.
 *
 * Built in memory: a spec asks for the rows it needs. Two calls with the same
 * rows give the same bytes (fixed workbook dates, archive times zeroed), so a
 * spec can send "the same file again".
 */

export type CardCell = string | number | Date | null;

export interface CardRow {
  /** The company or location name as the file writes it. */
  company: string | null;
  plate: string | null;
  product: string | null;
  /** A date cell; null for a blank date. */
  at: Date | null;
  /** Turkish-format text (`1.168,50`), a number cell, or null for blank. */
  quantity: string | number | null;
  /** The sale id (`Satış ID`): the repeat key when mapped. */
  saleId?: string | null;
}

export const CARD_HEADERS = [
  'Sıra', 'Şirket', 'Kart No', 'Plaka', 'Ürün', 'İstasyon', 'Tarih', 'Miktar (LT)', 'Birim Fiyat', 'Tutar (TL)', 'Satış ID',
] as const;

/** The 1-based column of each header, as the columns step numbers them. */
export const CARD_COLUMN = Object.fromEntries(CARD_HEADERS.map((h, i) => [h, i + 1])) as Record<(typeof CARD_HEADERS)[number], number>;

/** The header row's 1-based number: below the title and the period line. */
export const CARD_HEADER_ROW = 3;

const FIXED = new Date(Date.UTC(2025, 0, 1));

/** A wall-clock date-time as the file writes it (exceljs stores a Date as its UTC reading). */
export const at = (y: number, m: number, d: number, h = 0, min = 0): Date => new Date(Date.UTC(y, m - 1, d, h, min));

/**
 * A card export holding `rows`, then a TOPLAM row carrying `total` (when
 * given) in the quantity column. `extra` varies a column the upload never
 * maps, to make a file of the same rows with other bytes.
 */
export async function cardWorkbook(rows: CardRow[], options: { total?: string; extra?: string; recordHeader?: string } = {}): Promise<Buffer> {
  const grid: CardCell[][] = [
    ['Kart Hareketleri Raporu (sentetik test verisi)'],
    [`Dönem: 01.01.2025 - 31.12.2025${options.extra ? ` ${options.extra}` : ''}`],
    CARD_HEADERS.map(header => header === 'Satış ID' ? options.recordHeader ?? header : header),
    ...rows.map((r, i): CardCell[] => [
      i + 1,
      r.company,
      `7090 00${String(1000 + i).padStart(4, '0')} 0000`,
      r.plate,
      r.product,
      'Örnek İstasyon',
      r.at,
      r.quantity,
      '42,15',
      '1.000,00',
      r.saleId === undefined ? `S-${String(i + 1).padStart(6, '0')}` : r.saleId,
    ]),
  ];
  if (options.total !== undefined) grid.push(['TOPLAM', null, null, null, null, null, null, options.total, null, null, null]);
  return workbook('Hareketler', grid);
}

/**
 * A depot's yearly sheet (no date column: the period is given for the file):
 * company, unit number, product and litres.
 */
export async function depotWorkbook(rows: Array<{ company: string; plate: string; product: string; quantity: string }>): Promise<Buffer> {
  return workbook('Depo', [['Şirket', 'Plaka', 'Ürün', 'Miktar (LT)'], ...rows.map((r) => [r.company, r.plate, r.product, r.quantity])]);
}

async function workbook(name: string, rows: CardCell[][]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'TonyAI test fixtures';
  wb.lastModifiedBy = 'TonyAI test fixtures';
  wb.created = FIXED;
  wb.modified = FIXED;
  wb.lastPrinted = FIXED;
  const ws = wb.addWorksheet(name);
  for (const values of rows) {
    const row = ws.addRow(values.map((v) => (v === null ? undefined : v)));
    values.forEach((v, i) => {
      if (v instanceof Date) row.getCell(i + 1).numFmt = 'dd.mm.yyyy hh:mm';
    });
  }
  return zeroArchiveTimes(Buffer.from(await wb.xlsx.writeBuffer()));
}

/** Zero every entry's DOS time and date, in the local headers and the central directory. */
function zeroArchiveTimes(archive: Buffer): Buffer {
  const out = Buffer.from(archive);
  let eocd = out.length - 22;
  while (eocd >= 0 && out.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  if (eocd < 0) throw new Error('not a zip archive');
  const entries = out.readUInt16LE(eocd + 10);
  let offset = out.readUInt32LE(eocd + 16);
  for (let i = 0; i < entries; i += 1) {
    if (out.readUInt32LE(offset) !== 0x02014b50) throw new Error('bad central directory');
    out.writeUInt32LE(0, offset + 12);
    const local = out.readUInt32LE(offset + 42);
    if (out.readUInt32LE(local) !== 0x04034b50) throw new Error('bad local header');
    out.writeUInt32LE(0, local + 10);
    offset += 46 + out.readUInt16LE(offset + 28) + out.readUInt16LE(offset + 30) + out.readUInt16LE(offset + 32);
  }
  return out;
}
