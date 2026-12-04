import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BULK_FILE_MAX_ROWS } from '@tonyai/shared-types';
import { describe, expect, it } from 'vitest';
import type { BulkFileRow } from '../../bulk-upload/bulk-file-reader';
import { nameIndex, type EntityRegister } from '../entities';
import { NO_ANSWERS, planRows } from '../plan';
import { BulkChoicesDto } from './bulk-upload.dto';

/**
 * The choices a values, preview or send request carries (owner review P2):
 * every key the values step returns is accepted back, and a file of the
 * published size can be answered whole.
 */

const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const register: EntityRegister = { entities: [], byKey: new Map() };

const errorsOf = async (body: unknown) => validate(plainToInstance(BulkChoicesDto, body), { whitelist: true, forbidNonWhitelisted: true });
const COLUMNS = { entity: 1, plate: 2, fuel: 3, quantity: 4, period: 5 };

describe('BulkChoicesDto', () => {
  it('accepts back every key the values step returns, however long the file\'s text', async () => {
    const long = (tail: string) => `${'Kartlı Akaryakıt Ürünü '.repeat(40)}${tail}`;
    const rows: BulkFileRow[] = [
      [long('Fleet'), `UNIT${'9'.repeat(900)}`, long('X'), '10', '01.01.2025'],
    ].map((values, i) => ({ row: i + 2, cells: values.map((value, c) => ({ column: c + 1, value, kind: 'text' as const })) }));
    const plan = planRows({
      rows, headers: [], date1904: false, columns: COLUMNS, fileValues: {}, register, index: nameIndex(register),
      authorised: new Set([B]), saved: { entities: new Map(), fuels: new Map(), usages: new Map() }, answers: NO_ANSWERS,
    });
    const body = {
      columns: COLUMNS,
      answers: {
        entities: [...plan.entityValues.keys()].map((key) => ({ key, answer: 'entity', entityKey: B })),
        fuels: [...plan.fuelValues.keys()].map((key) => ({ key, answer: 'diesel' })),
        usages: [...plan.usageValues.keys()].map((key) => ({ key, usage: 'off_road' })),
      },
    };
    expect(body.answers.entities).toHaveLength(1);
    expect(body.answers.fuels).toHaveLength(1);
    expect(body.answers.usages).toHaveLength(1);
    expect(await errorsOf(body)).toEqual([]);
  });

  it('accepts as many answers of each kind as a file holds rows, and refuses one more', async () => {
    const usages = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `UNIT${i}`, usage: 'off_road' }));
    expect(await errorsOf({ columns: COLUMNS, answers: { usages: usages(BULK_FILE_MAX_ROWS) } })).toEqual([]);
    const over = await errorsOf({ columns: COLUMNS, answers: { usages: usages(BULK_FILE_MAX_ROWS + 1) } });
    expect(over.map((e) => e.property)).toEqual(['answers']);
  });

  it('still refuses a key past the bound', async () => {
    const errors = await errorsOf({ columns: COLUMNS, answers: { fuels: [{ key: 'a'.repeat(513), answer: 'diesel' }] } });
    expect(errors.map((e) => e.property)).toEqual(['answers']);
  });
});
