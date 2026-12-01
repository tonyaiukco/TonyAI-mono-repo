import {
  OFFERED_LOCATION_TYPES,
  type CreateSubsidiaryLocationInput,
  type LocationDTO,
  type OfferedLocationType,
  type UpdateLocationInput,
} from '@/lib/types';

/** The location form (Phase 3, Bug Report v5 item 09): a name, a type and an optional city. */
export interface LocationForm {
  name: string;
  /** '' until one is chosen. */
  locationType: OfferedLocationType | '' | string;
  city: string;
}

/** The catalogue key of the form's one refusal, under `subsidiaries.locations`. */
export type LocationFormRefusal = 'nameRequired' | 'typeRequired';

export type LocationPayload =
  | { refusal: LocationFormRefusal; create?: never; update?: never }
  | { refusal?: never; create: CreateSubsidiaryLocationInput; update: UpdateLocationInput };

const isOffered = (value: string): value is OfferedLocationType =>
  (OFFERED_LOCATION_TYPES as readonly string[]).includes(value);

/**
 * What the form sends. A new location needs a name and one of the offered
 * types; its geography is left to the server (the company's). An edit sends
 * the name and the city, and the type only when one of the offered types was
 * chosen — so a location stored without a type, or with an earlier type, is
 * saved as it was.
 */
export function locationFormPayload(form: LocationForm, editing: Pick<LocationDTO, 'locationType'> | null): LocationPayload {
  const name = form.name.trim();
  if (name.length === 0) return { refusal: 'nameRequired' };
  const city = form.city.trim() || null;
  const chosen = isOffered(form.locationType) ? form.locationType : null;
  if (!editing && !chosen) return { refusal: 'typeRequired' };
  const update: UpdateLocationInput = { name, city };
  if (chosen && chosen !== editing?.locationType) update.locationType = chosen;
  return { create: { name, city, locationType: chosen as OfferedLocationType }, update };
}
