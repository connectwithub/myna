/**
 * Shared state and the handler contract of the fake Graph API.
 *
 * The router (`fake-graph-api.ts`) owns the HTTP server, the request log, the
 * failure queue and the token check. Everything a resource does lives in a module
 * under `handlers/` that exports its routes, which the router registers:
 *
 * ```ts
 * export const mediaRoutes: ReadonlyArray<FakeRoute> = [
 *   { method: 'POST', path: '/:phoneNumberId/media', handler: upload },
 *   { method: 'GET', path: '/:mediaId', handler: getMedia },
 * ];
 * ```
 *
 * **Paths** are matched below the version segment (`/v25.0`), one segment per
 * part. `:name` captures a segment, URI-decoded, into `req.params.name`. The names
 * in {@link OBJECT_PARAMS} (`:phoneNumberId`, `:businessAccountId`, `:mediaId`,
 * `:templateId`) match only an id the fake holds, so several resources can share
 * `/{id}` the way the Graph API does, and an unknown id falls through to the
 * router's 100/33 answer. A route with `unversioned: true` matches paths that have
 * no version segment, such as a download URL a handler hands out.
 *
 * **Handlers** receive a {@link FakeContext}: the shared {@link FakeState}, the
 * request with its body both as bytes (`rawBody`) and parsed (`body`: JSON value,
 * `FormData` for multipart, text otherwise), and the response. They answer with
 * {@link sendJson}, {@link sendError}, {@link sendInvalidParameter},
 * {@link sendUnsupported} or {@link sendBytes}, and change the state in place. By
 * the time a handler runs, the router has logged the request, consumed any queued
 * failure and checked the token.
 *
 * **State** holds one phone number and one business account. `reset()` empties
 * every store and restores the seeded templates, phone number and business profile.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { z } from 'zod';

/** Defaults the fake uses when an option is not given. Fixtures scrub real ids to these. */
export const FAKE_DEFAULTS = {
  accessToken: 'test-access-token',
  phoneNumberId: '100000000000001',
  businessAccountId: '200000000000001',
  displayPhoneNumber: '+1 555-000-0000',
  verifiedName: 'Myna Test',
  /** Page size of a template list request that sends no `limit`. */
  templatePageSize: 25,
} as const;

/** First ids handed out for new objects: media `300000000000001`, templates `400000000000001`. */
export const FAKE_ID_BASES = {
  media: 300_000_000_000_000,
  template: 400_000_000_000_000,
} as const;

/** A message (or, in `readReceipts`, a mark-as-read request) the fake accepted. */
export interface AcceptedMessage {
  /** The `wamid` the fake assigned, or for a read receipt the `message_id` it marks as read. */
  id: string;
  /** The phone number the request was made on. */
  phoneNumberId: string;
  /** The request body after validation. */
  payload: unknown;
  /** When the fake accepted it. */
  acceptedAt: Date;
}

/** A file uploaded to the fake. Records are live: a test may change one to simulate corruption. */
export interface FakeStoredMedia {
  /** The media id the upload returned. */
  id: string;
  /** The phone number the media was uploaded on. A media id belongs to that number only. */
  phoneNumberId: string;
  /** The MIME type the upload declared. */
  mimeType: string;
  /** The uploaded file. */
  bytes: Uint8Array;
  /** The hash the fake reports for `bytes`. */
  sha256: string;
  /** File name from the upload form, when it had one. */
  filename: string | undefined;
  /** When the fake received the upload. */
  uploadedAt: Date;
}

/**
 * A message template as the Graph API returns it from `GET /{template-id}`,
 * unknown fields included, so reads and edits can be checked field for field.
 */
export interface FakeStoredTemplate {
  /** The template id. */
  id: string;
  /** The template name, shared by its languages. */
  name: string;
  /** Language and locale code, e.g. `en_US`. */
  language: string;
  /** Review status, e.g. `APPROVED` or `PENDING`. */
  status: string;
  /** `UTILITY`, `MARKETING` or `AUTHENTICATION`. */
  category: string;
  /** Components in Meta's format, e.g. `{ type: 'BODY', text: 'Hi {{1}}' }`. */
  components: Array<Record<string, unknown>>;
  /** Returned on every template, as Meta does. `false` unless the template says otherwise. */
  disable_ios_autofill?: boolean;
  /** Returned on every template, as Meta does. `false` unless the template says otherwise. */
  is_primary_device_delivery_only?: boolean;
  /** Any other field, returned as stored. */
  [field: string]: unknown;
}

/**
 * A template with the boolean fields Meta returns on every template filled in as
 * `false`, unless the template already carries them. Every template the fake
 * stores, seeded or created, goes through this, so reads and list pages need no
 * further handling.
 */
export function withTemplateFlags(template: FakeStoredTemplate): FakeStoredTemplate {
  return { disable_ios_autofill: false, is_primary_device_delivery_only: false, ...template };
}

/** Everything handlers share. Fields without `readonly` may be replaced wholesale. */
export interface FakeState {
  /** Where the fake listens, e.g. `http://127.0.0.1:43123`. For URLs a handler hands out. */
  readonly baseUrl: string;
  readonly accessToken: string;
  readonly phoneNumberId: string;
  readonly businessAccountId: string;
  /**
   * Phone numbers allowed in `to`, without a leading `+`. Once set, a send by
   * `recipient` is refused with 131030 too, as on a Meta test number; `undefined`
   * accepts everyone.
   */
  readonly allowedRecipients: ReadonlyArray<string> | undefined;
  /** Page size of a template list request that sends no `limit`. */
  readonly templatePageSize: number;
  /**
   * Answer a template send that names an unknown template or language with 132001,
   * and an authentication template sent to a `recipient` with 131062.
   */
  readonly strictTemplates: boolean;

  /** Sends accepted, in order. */
  readonly accepted: AcceptedMessage[];
  /** Mark-as-read requests accepted, in order. */
  readonly readReceipts: AcceptedMessage[];
  /** Uploaded media by media id. */
  readonly media: Map<string, FakeStoredMedia>;
  /** The business account's templates in list order, oldest first. */
  readonly templates: FakeStoredTemplate[];
  /** What `GET /{phone-number-id}` returns, in Meta's field names. */
  phoneNumber: Record<string, unknown>;
  /** The business profile: one entry of `whatsapp_business_profile`'s `data`, in Meta's field names. */
  businessProfile: Record<string, unknown>;

  /** A new numeric id, never handed out twice between resets and never one already in use. */
  newObjectId(kind: keyof typeof FAKE_ID_BASES): string;
}

/** What the router passes to {@link createFakeState}, with every default resolved. */
export interface FakeStateConfig {
  baseUrl: string;
  accessToken: string;
  phoneNumberId: string;
  businessAccountId: string;
  allowedRecipients: ReadonlyArray<string> | undefined;
  /** Seed; copied, so later changes to these objects do not reach the fake. */
  templates: ReadonlyArray<FakeStoredTemplate>;
  /** Fields merged over the default phone number record. Copied, like `templates`. */
  phoneNumber: Readonly<Record<string, unknown>>;
  /** Fields merged over the default business profile. Copied, like `templates`. */
  businessProfile: Readonly<Record<string, unknown>>;
  templatePageSize: number;
  strictTemplates: boolean;
}

export type FakeMethod = 'GET' | 'POST' | 'DELETE';

export interface FakeRequest {
  readonly method: FakeMethod;
  /** Absolute URL of the request, query included. */
  readonly url: URL;
  /** Captured `:name` segments, URI-decoded. */
  readonly params: Readonly<Record<string, string>>;
  readonly headers: IncomingHttpHeaders;
  /** The body exactly as received; empty when there was none. */
  readonly rawBody: Uint8Array;
  /** `rawBody` through {@link parseBody}. */
  readonly body: unknown;
}

export interface FakeContext {
  readonly state: FakeState;
  readonly req: FakeRequest;
  readonly res: ServerResponse;
}

/** Answers one request. A thrown error becomes a 500 with Meta code 1. */
export type FakeHandler = (context: FakeContext) => void | Promise<void>;

export interface FakeRoute {
  method: FakeMethod;
  /** Pattern below the version segment, e.g. `'/:phoneNumberId/messages'`. */
  path: string;
  /** Match paths without a version segment instead. Default false. */
  unversioned?: boolean;
  handler: FakeHandler;
}

/**
 * Path parameters that name a Graph object. A route segment with one of these
 * names matches only an id the fake holds; any other `:name` matches any segment.
 */
export const OBJECT_PARAMS: Readonly<Record<string, (id: string, state: FakeState) => boolean>> = {
  phoneNumberId: (id, state) => id === state.phoneNumberId,
  businessAccountId: (id, state) => id === state.businessAccountId,
  mediaId: (id, state) => state.media.has(id),
  templateId: (id, state) => state.templates.some((t) => t.id === id),
};

/** Build the state for one fake, plus the function that restores it for `reset()`. */
export function createFakeState(config: FakeStateConfig): { state: FakeState; reset: () => void } {
  const seed = config.templates.map((t) => withTemplateFlags(structuredClone(t)));
  const phoneNumberSeed = structuredClone(config.phoneNumber);
  const businessProfileSeed = structuredClone(config.businessProfile);
  const phoneNumber = (): Record<string, unknown> => ({
    ...defaultPhoneNumber(config.phoneNumberId),
    ...structuredClone(phoneNumberSeed),
    id: config.phoneNumberId,
  });
  const businessProfile = (): Record<string, unknown> => ({
    ...defaultBusinessProfile(),
    ...structuredClone(businessProfileSeed),
  });
  const issued: Record<keyof typeof FAKE_ID_BASES, number> = { media: 0, template: 0 };

  const state: FakeState = {
    baseUrl: config.baseUrl,
    accessToken: config.accessToken,
    phoneNumberId: config.phoneNumberId,
    businessAccountId: config.businessAccountId,
    allowedRecipients: config.allowedRecipients,
    templatePageSize: config.templatePageSize,
    strictTemplates: config.strictTemplates,
    accepted: [],
    readReceipts: [],
    media: new Map(),
    templates: seed.map((t) => structuredClone(t)),
    phoneNumber: phoneNumber(),
    businessProfile: businessProfile(),
    newObjectId(kind) {
      for (;;) {
        issued[kind] += 1;
        const id = String(FAKE_ID_BASES[kind] + issued[kind]);
        const taken =
          kind === 'media' ? state.media.has(id) : state.templates.some((t) => t.id === id);
        if (!taken) return id;
      }
    },
  };

  const reset = (): void => {
    state.accepted.length = 0;
    state.readReceipts.length = 0;
    state.media.clear();
    state.templates.splice(0, state.templates.length, ...seed.map((t) => structuredClone(t)));
    state.phoneNumber = phoneNumber();
    state.businessProfile = businessProfile();
    issued.media = 0;
    issued.template = 0;
  };

  return { state, reset };
}

function defaultPhoneNumber(phoneNumberId: string): Record<string, unknown> {
  return {
    id: phoneNumberId,
    display_phone_number: FAKE_DEFAULTS.displayPhoneNumber,
    verified_name: FAKE_DEFAULTS.verifiedName,
    quality_rating: 'GREEN',
    code_verification_status: 'NOT_VERIFIED',
    throughput: { level: 'STANDARD' },
    whatsapp_business_manager_messaging_limit: 'TIER_250',
  };
}

function defaultBusinessProfile(): Record<string, unknown> {
  return { messaging_product: 'whatsapp', about: 'Myna test number', vertical: 'OTHER' };
}

/** A new message id in Meta's `wamid.` form. */
export function newWamid(): string {
  return `wamid.${randomBytes(24).toString('base64url')}`;
}

/** A phone number as the fake compares them: trimmed, without the leading `+`. */
export function normalisePhone(value: string): string {
  return value.trim().replace(/^\+/, '');
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

/** Answer with Meta's error envelope. `fbtrace_id` is added. */
export function sendError(
  res: ServerResponse,
  status: number,
  error: Record<string, unknown>,
  retryAfterSeconds?: number,
): void {
  const headers: Record<string, string> = {};
  if (retryAfterSeconds !== undefined) headers['retry-after'] = String(retryAfterSeconds);
  sendJson(
    res,
    status,
    { error: { ...error, fbtrace_id: randomBytes(8).toString('base64url') } },
    headers,
  );
}

/** Meta's generic "(#100) Invalid parameter", with the bad field named in `error_data.details`. */
export function sendInvalidParameter(res: ServerResponse, details: string): void {
  sendError(res, 400, {
    code: 100,
    type: 'OAuthException',
    message: '(#100) Invalid parameter',
    error_data: { messaging_product: 'whatsapp', details },
  });
}

/** Meta's 100/33: the object does not exist, or does not support this method and edge. */
export function sendUnsupported(res: ServerResponse, method: string, objectId?: string): void {
  const verb = method.toLowerCase();
  sendError(res, 400, {
    code: 100,
    error_subcode: 33,
    type: 'GraphMethodException',
    message:
      objectId === undefined
        ? `Unsupported ${verb} request.`
        : `Unsupported ${verb} request. Object with ID '${objectId}' does not exist, cannot be loaded due to missing permissions, or does not support this operation.`,
  });
}

export function sendBytes(
  res: ServerResponse,
  status: number,
  bytes: Uint8Array,
  contentType: string,
): void {
  res.writeHead(status, { 'content-type': contentType, 'content-length': String(bytes.length) });
  res.end(bytes);
}

/** The first issue of a Zod error as `path: message`, the way Meta names a bad field. */
export function zodDetails(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue ? `${issue.path.join('.')}: ${issue.message}` : 'Invalid parameter';
}

export function readBody(req: IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

/**
 * Parse a request body: `undefined` when empty, a `FormData` for a well-formed
 * `multipart/form-data` body, the JSON value when the text is JSON, else the text.
 */
export async function parseBody(
  raw: Uint8Array,
  contentType: string | undefined,
): Promise<unknown> {
  if (raw.length === 0) return undefined;
  if (contentType?.toLowerCase().startsWith('multipart/form-data')) {
    try {
      return await new Response(raw, { headers: { 'content-type': contentType } }).formData();
    } catch {
      // Malformed multipart: fall through and keep it as text.
    }
  }
  const text = new TextDecoder().decode(raw);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
