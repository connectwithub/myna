/** Helpers around cloud-api's fake Graph API for campaign tests. */
import type { CloudApiClientOptions } from '@mynakit/cloud-api';
import {
  type AcceptedMessage,
  type FakeGraphApi,
  type FakeGraphApiOptions,
  type RecordedRequest,
  startFakeGraphApi,
} from '@mynakit/cloud-api/testing';

export type { FakeGraphApi };

/** The parts of an accepted template send that campaign tests look at. */
export interface SentPayload {
  /** The recipient's phone number, for a send by phone. */
  readonly to?: string;
  /** The recipient's business-scoped user id, for a send by user id. */
  readonly recipient?: string;
  /** The callback data the send carried. */
  readonly biz_opaque_callback_data?: string;
  /** The template part of the message. */
  readonly template?: { readonly name: string; readonly language: { readonly code: string } };
}

/** Start a fake Graph API. Close it with `graph.close()`. */
export function startGraph(options: FakeGraphApiOptions = {}): Promise<FakeGraphApi> {
  return startFakeGraphApi(options);
}

/** Client options for the fake's phone number, with transport retries off, as the runner forces. */
export function clientOptions(
  graph: FakeGraphApi,
  overrides: Partial<CloudApiClientOptions> = {},
): CloudApiClientOptions {
  return {
    accessToken: graph.accessToken,
    phoneNumberId: graph.phoneNumberId,
    baseUrl: graph.baseUrl,
    retry: false,
    ...overrides,
  };
}

/** The body of a recorded request or accepted send, as a send payload. */
export function payloadOf(
  message: Pick<AcceptedMessage, 'payload'> | Pick<RecordedRequest, 'body'>,
): SentPayload {
  const value = 'payload' in message ? message.payload : message.body;
  return (value ?? {}) as SentPayload;
}

/** The `to` or `recipient` a send names, whichever it has. */
export function targetOfPayload(payload: SentPayload): string | undefined {
  return payload.to ?? payload.recipient;
}

/** A `failNext` predicate that matches send requests to `target`, a phone number or user id. */
export function sentTo(target: string): (request: RecordedRequest) => boolean {
  return (request) => {
    const body = request.body as { to?: unknown; recipient?: unknown } | undefined;
    return body?.to === target || body?.recipient === target;
  };
}

/** The recipients (`to` or `recipient`) of every accepted send, in order, duplicates included. */
export function acceptedTo(graph: FakeGraphApi): Array<string | undefined> {
  return graph.accepted.map((m) => targetOfPayload(payloadOf(m)));
}

/** How many different values a list holds. */
export function distinctCount(values: ReadonlyArray<unknown>): number {
  return new Set(values).size;
}

/** Every request made for `target`, a phone number or user id, accepted or not. */
export function requestsTo(graph: FakeGraphApi, target: string): RecordedRequest[] {
  return graph.requests.filter(sentTo(target));
}

/** The callback data of the first accepted send to `target`, a phone number or user id. */
export function callbackDataFor(graph: FakeGraphApi, target: string): string | undefined {
  const sent = graph.accepted.find((m) => targetOfPayload(payloadOf(m)) === target);
  return sent ? payloadOf(sent).biz_opaque_callback_data : undefined;
}
