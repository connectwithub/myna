import { describe, expect, expectTypeOf, it } from 'vitest';
import type * as CloudApi from '../src/index.js';
import type * as Testing from '../src/testing/index.js';

// The published surface of both entry points. Adding or removing an export is a
// deliberate change: update these lists in the same commit, with a changeset.

const RUNTIME_EXPORTS = [
  'AudioMessageSchema',
  'AuthError',
  'BusinessProfileApi',
  'BusinessProfileSchema',
  'CloudApiClient',
  'ContactsMessageSchema',
  'CreateTemplateResponseSchema',
  'DEFAULT_GRAPH_API_VERSION',
  'DEFAULT_GRAPH_BASE_URL',
  'DEFAULT_RETRY_POLICY',
  'DEFAULT_TRUSTED_HOSTS',
  'DocumentMessageSchema',
  'GraphTransport',
  'ImageMessageSchema',
  'InteractiveMessageSchema',
  'LIMITS',
  'LocationMessageSchema',
  'MEDIA_TYPES',
  'MarkReadRequestSchema',
  'MediaApi',
  'MediaInfoSchema',
  'MessageTemplateSchema',
  'MessagesApi',
  'MetaApiError',
  'MetaErrorResponseSchema',
  'MynaError',
  'NO_META_CODE',
  'NetworkError',
  'OutboundMessageSchema',
  'PermanentError',
  'PhoneNumberApi',
  'PhoneNumberInfoSchema',
  'RateLimitError',
  'ReactionMessageSchema',
  'RecipientError',
  'RecipientSchema',
  'ReplyContextSchema',
  'SendMessageResponseSchema',
  'StickerMessageSchema',
  'SuccessResponseSchema',
  'TemplateError',
  'TemplateListPageSchema',
  'TemplateMessageSchema',
  'TemplatesApi',
  'TextMessageSchema',
  'TransientError',
  'UnexpectedResponseError',
  'UploadMediaResponseSchema',
  'ValidationError',
  'VideoMessageSchema',
  'classifyMetaError',
  'isKnownMetaErrorCode',
];

const TESTING_RUNTIME_EXPORTS = ['startFakeGraphApi'];

/**
 * Type-only exports. TypeScript cannot list a module's types at runtime, so
 * these are checked by `pnpm typecheck`: each name below must resolve.
 */
type TypeExports = [
  CloudApi.AudioMessage,
  CloudApi.BusinessProfile,
  CloudApi.Classification,
  CloudApi.CloudApiClientOptions,
  CloudApi.ContactsMessage,
  CloudApi.CreatedTemplate,
  CloudApi.CreateTemplateInput,
  CloudApi.DeleteTemplateInput,
  CloudApi.DocumentMessage,
  CloudApi.DownloadedMedia,
  CloudApi.EditTemplateInput,
  CloudApi.ErrorCategory,
  CloudApi.ImageMessage,
  CloudApi.InteractiveHeaderInput,
  CloudApi.InteractiveMessage,
  CloudApi.ListTemplatesOptions,
  CloudApi.LocationMessage,
  CloudApi.MarkReadInput,
  CloudApi.MarkReadRequest,
  CloudApi.MediaInfo,
  CloudApi.MediaRef,
  CloudApi.MessageTemplate,
  CloudApi.MetaApiErrorInit,
  CloudApi.MetaErrorBody,
  CloudApi.MetaErrorResponse,
  CloudApi.OutboundMessage,
  CloudApi.PhoneNumberInfo,
  CloudApi.ReactionMessage,
  CloudApi.RequestOptions<typeof CloudApi.SuccessResponseSchema>,
  CloudApi.RetryPolicy,
  CloudApi.SendAudioInput,
  CloudApi.SendContactsInput,
  CloudApi.SendCtaUrlInput,
  CloudApi.SendDocumentInput,
  CloudApi.SendImageInput,
  CloudApi.SendInputBase,
  CloudApi.SendListInput,
  CloudApi.SendLocationInput,
  CloudApi.SendMessageResponse,
  CloudApi.SendReactionInput,
  CloudApi.SendReplyButtonsInput,
  CloudApi.SendStickerInput,
  CloudApi.SendTemplateInput,
  CloudApi.SendTextInput,
  CloudApi.SendVideoInput,
  CloudApi.SentMessage,
  CloudApi.StickerMessage,
  CloudApi.SuccessResponse,
  CloudApi.TemplateButtonInput,
  CloudApi.TemplateHeaderInput,
  CloudApi.TemplateMessage,
  CloudApi.TextMessage,
  CloudApi.TransportOptions,
  CloudApi.UpdateBusinessProfileInput,
  CloudApi.UploadedMedia,
  CloudApi.UploadMediaInput,
  CloudApi.ValidationIssue,
  CloudApi.VideoMessage,
  Testing.AcceptedMessage,
  Testing.FakeFailure,
  Testing.FakeGraphApi,
  Testing.FakeGraphApiOptions,
  Testing.FakeStoredMedia,
  Testing.FakeStoredTemplate,
  Testing.RecordedRequest,
];

describe('public API', () => {
  it('@mynakit/cloud-api exports exactly the listed runtime names', async () => {
    const names = Object.keys(await import('../src/index.js')).sort();
    expect(names).toEqual([...RUNTIME_EXPORTS].sort());
  });

  it('@mynakit/cloud-api/testing exports exactly the listed runtime names', async () => {
    const names = Object.keys(await import('../src/testing/index.js')).sort();
    expect(names).toEqual([...TESTING_RUNTIME_EXPORTS].sort());
  });

  it('keeps the runtime lists sorted, so a diff shows what changed', () => {
    expect(RUNTIME_EXPORTS).toEqual([...RUNTIME_EXPORTS].sort());
    expect(TESTING_RUNTIME_EXPORTS).toEqual([...TESTING_RUNTIME_EXPORTS].sort());
  });

  it('exports the listed types', () => {
    expectTypeOf<TypeExports>().toBeArray();
  });
});
