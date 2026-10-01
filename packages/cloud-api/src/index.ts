/**
 * Typed client for the WhatsApp Cloud API: messages, media, templates, the
 * phone number and its business profile, with Zod schemas in Meta's wire format
 * (webhook payloads included) and a typed error for every Meta error category.
 *
 * The fake Graph API for tests is in `@mynakit/cloud-api/testing`.
 *
 * @module index
 */
export { CloudApiClient, type CloudApiClientOptions } from './client.js';
export {
  type Classification,
  classifyMetaError,
  type ErrorCategory,
  isKnownMetaErrorCode,
  META_ERROR_CODES,
  type MetaErrorCodeInfo,
} from './errors/categories.js';
export {
  AuthError,
  MetaApiError,
  type MetaApiErrorInit,
  type MetaErrorBody,
  MynaError,
  NetworkError,
  PermanentError,
  RateLimitError,
  RecipientError,
  TemplateError,
  TransientError,
  UnexpectedResponseError,
  ValidationError,
  type ValidationIssue,
} from './errors/errors.js';
export {
  type DownloadedMedia,
  MediaApi,
  type UploadedMedia,
  type UploadMediaInput,
} from './resources/media.js';
export {
  type InteractiveHeaderInput,
  type MarkReadInput,
  type MediaRef,
  MessagesApi,
  type SendAudioInput,
  type SendContactsInput,
  type SendCtaUrlInput,
  type SendDocumentInput,
  type SendImageInput,
  type SendInputBase,
  type SendListInput,
  type SendLocationInput,
  type SendReactionInput,
  type SendReplyButtonsInput,
  type SendStickerInput,
  type SendTemplateInput,
  type SendTextInput,
  type SendVideoInput,
  type SentMessage,
  type TemplateButtonInput,
  type TemplateHeaderInput,
} from './resources/messages.js';
export { BusinessProfileApi, PhoneNumberApi } from './resources/phone-number.js';
export {
  type DeleteTemplateInput,
  type ListTemplatesOptions,
  TemplatesApi,
} from './resources/templates.js';
export {
  type MetaErrorResponse,
  MetaErrorResponseSchema,
  type SuccessResponse,
  SuccessResponseSchema,
} from './schemas/common.js';
export { LIMITS } from './schemas/limits.js';
export {
  MEDIA_TYPES,
  type MediaInfo,
  MediaInfoSchema,
  UploadMediaResponseSchema,
} from './schemas/media.js';
export {
  type AudioMessage,
  AudioMessageSchema,
  type ContactsMessage,
  ContactsMessageSchema,
  type DocumentMessage,
  DocumentMessageSchema,
  type ImageMessage,
  ImageMessageSchema,
  type InteractiveMessage,
  InteractiveMessageSchema,
  type LocationMessage,
  LocationMessageSchema,
  type MarkReadRequest,
  MarkReadRequestSchema,
  type OutboundMessage,
  OutboundMessageSchema,
  type ReactionMessage,
  ReactionMessageSchema,
  RecipientSchema,
  ReplyContextSchema,
  type SendMessageResponse,
  SendMessageResponseSchema,
  type StickerMessage,
  StickerMessageSchema,
  type TemplateMessage,
  TemplateMessageSchema,
  type TextMessage,
  TextMessageSchema,
  type VideoMessage,
  VideoMessageSchema,
} from './schemas/messages.js';
export {
  type BusinessProfile,
  BusinessProfileSchema,
  type PhoneNumberInfo,
  PhoneNumberInfoSchema,
  type UpdateBusinessProfileInput,
} from './schemas/phone-number.js';
export {
  type CreatedTemplate,
  type CreateTemplateInput,
  CreateTemplateRequestSchema,
  CreateTemplateResponseSchema,
  type EditTemplateInput,
  EditTemplateRequestSchema,
  type MessageTemplate,
  MessageTemplateSchema,
  TemplateListPageSchema,
} from './schemas/templates.js';
export {
  type AccountUpdate,
  AccountUpdateSchema,
  type Conversation,
  ConversationSchema,
  DELIVERY_STATUS_RANK,
  DELIVERY_STATUSES,
  type DeliveryStatus,
  INBOUND_MESSAGE_TYPES,
  type InboundContact,
  InboundContactSchema,
  type InboundMessage,
  InboundMessageSchema,
  type InboundMessageType,
  isTerminalStatus,
  type MessageStatus,
  MessageStatusSchema,
  type MessagesChangeValue,
  MessagesChangeValueSchema,
  nextStatus,
  type PhoneNumberNameUpdate,
  PhoneNumberNameUpdateSchema,
  type PhoneNumberQualityUpdate,
  PhoneNumberQualityUpdateSchema,
  type Pricing,
  PricingSchema,
  type Referral,
  ReferralSchema,
  type TemplateCategoryUpdate,
  TemplateCategoryUpdateSchema,
  type TemplateQualityUpdate,
  TemplateQualityUpdateSchema,
  type TemplateStatusUpdate,
  TemplateStatusUpdateSchema,
  type UserPreferencesUpdate,
  UserPreferencesUpdateSchema,
  WEBHOOK_FIELDS,
  type WebhookChange,
  WebhookChangeSchema,
  type WebhookError,
  WebhookErrorSchema,
  type WebhookField,
  type WebhookMetadata,
  WebhookMetadataSchema,
  type WebhookPayload,
  WebhookPayloadSchema,
} from './schemas/webhooks.js';
export { DEFAULT_RETRY_POLICY, type RetryPolicy } from './transport/retry.js';
export {
  DEFAULT_GRAPH_API_VERSION,
  DEFAULT_GRAPH_BASE_URL,
  DEFAULT_TRUSTED_HOSTS,
  GraphTransport,
  NO_META_CODE,
  type RequestOptions,
  type TransportOptions,
} from './transport/transport.js';
