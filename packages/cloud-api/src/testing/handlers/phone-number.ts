import {
  BUSINESS_PROFILE_FIELDS,
  PHONE_NUMBER_FIELDS,
  UpdateBusinessProfileInputSchema,
} from '../../schemas/phone-number.js';
import {
  type FakeContext,
  type FakeRoute,
  sendInvalidParameter,
  sendJson,
  zodDetails,
} from '../state.js';

/** What `GET /{phone-number-id}` returns when a request names no fields. */
const PHONE_NUMBER_DEFAULT_FIELDS = [
  'id',
  'display_phone_number',
  'verified_name',
  'quality_rating',
] as const;

/**
 * `GET /{phone-number-id}`: answer `state.phoneNumber` cut down to the requested
 * `fields`, plus `id`. A field Meta does not document fails the whole read, as
 * it does there; a documented field the record does not hold is left out.
 */
function getPhoneNumber({ state, req, res }: FakeContext): void {
  const fields = requestedFields(req.url, PHONE_NUMBER_DEFAULT_FIELDS);
  const unknown = fields.find((field) => !isOneOf(PHONE_NUMBER_FIELDS, field));
  if (unknown !== undefined) {
    sendInvalidParameter(res, `fields: ${unknown} is not a field of a phone number`);
    return;
  }
  sendJson(res, 200, pick(state.phoneNumber, ['id', ...fields]));
}

/**
 * `GET /{phone-number-id}/whatsapp_business_profile`: answer `{ data: [profile] }`
 * with `state.businessProfile` cut down to the requested `fields`, plus
 * `messaging_product`, which Meta returns unasked.
 */
function getBusinessProfile({ state, req, res }: FakeContext): void {
  const fields = requestedFields(req.url, BUSINESS_PROFILE_FIELDS);
  const unknown = fields.find((field) => !isOneOf(BUSINESS_PROFILE_FIELDS, field));
  if (unknown !== undefined) {
    sendInvalidParameter(res, `fields: ${unknown} is not a field of a business profile`);
    return;
  }
  sendJson(res, 200, { data: [pick(state.businessProfile, ['messaging_product', ...fields])] });
}

/**
 * `POST /{phone-number-id}/whatsapp_business_profile`: check the fields with the
 * schema the client uses, then merge the ones given into `state.businessProfile`.
 * `messaging_product` must be `"whatsapp"`. A field left out keeps its value.
 */
function updateBusinessProfile({ state, req, res }: FakeContext): void {
  const body = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    sendInvalidParameter(res, 'body: expected a JSON object');
    return;
  }
  const { messaging_product: product, ...given } = body as Record<string, unknown>;
  if (product !== 'whatsapp') {
    sendInvalidParameter(res, 'messaging_product: expected "whatsapp"');
    return;
  }
  const parsed = UpdateBusinessProfileInputSchema.safeParse(given);
  if (!parsed.success) {
    sendInvalidParameter(res, zodDetails(parsed.error));
    return;
  }
  state.businessProfile = { ...state.businessProfile, ...definedEntries(parsed.data) };
  sendJson(res, 200, { success: true });
}

/** The comma-separated `fields` query parameter, or `defaults` when it is absent or empty. */
function requestedFields(url: URL, defaults: ReadonlyArray<string>): string[] {
  const fields = (url.searchParams.get('fields') ?? '')
    .split(',')
    .map((field) => field.trim())
    .filter((field) => field !== '');
  return fields.length > 0 ? fields : [...defaults];
}

function isOneOf(list: ReadonlyArray<string>, value: string): boolean {
  return list.includes(value);
}

/** The entries of `record` named in `keys`, in `keys` order, leaving out any it does not hold. */
function pick(
  record: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) {
    if (key in record) picked[key] = record[key];
  }
  return picked;
}

function definedEntries(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

/**
 * Phone number routes: read `/{phone-number-id}`, and read and update its
 * `whatsapp_business_profile`. Records live in `state.phoneNumber` and
 * `state.businessProfile`.
 */
export const phoneNumberRoutes: ReadonlyArray<FakeRoute> = [
  { method: 'GET', path: '/:phoneNumberId', handler: getPhoneNumber },
  { method: 'GET', path: '/:phoneNumberId/whatsapp_business_profile', handler: getBusinessProfile },
  {
    method: 'POST',
    path: '/:phoneNumberId/whatsapp_business_profile',
    handler: updateBusinessProfile,
  },
];
