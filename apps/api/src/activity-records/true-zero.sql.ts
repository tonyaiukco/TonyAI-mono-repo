import { Prisma } from '@tonyai/db';
import { CAPACITY_METHOD_CATEGORIES, SELF_GENERATION_KEYS } from '@tonyai/shared-types';

// SQL counterpart of isTrueZero for activity_records AS a. Guard the JSON access itself, including the
// array expansion, so nonzero activity never needs to fetch a TOASTed value.
export const trueZero = Prisma.sql`CASE
  WHEN a.activity_value IS DISTINCT FROM 0 THEN false
  WHEN a.category IN (${Prisma.join(CAPACITY_METHOD_CATEGORIES)}) THEN
    CASE WHEN jsonb_typeof(a.parameters->'equipment') = 'array' THEN
      jsonb_array_length(a.parameters->'equipment') > 0 AND NOT EXISTS (
        SELECT FROM jsonb_array_elements(a.parameters->'equipment') line
        WHERE line->'refillKg' IS DISTINCT FROM '0'::jsonb
      )
    ELSE false END
  WHEN a.category = 'Electricity' THEN
    a.parameters IS NULL OR a.parameters = 'null'::jsonb OR (
      jsonb_typeof(a.parameters) = 'object'
      AND NOT (jsonb_strip_nulls(a.parameters) ?| ARRAY[${Prisma.join(SELF_GENERATION_KEYS)}]::text[])
    )
  ELSE true END`;
