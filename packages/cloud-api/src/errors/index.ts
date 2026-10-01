export {
  type Classification,
  classifyMetaError,
  type ErrorCategory,
  isKnownMetaErrorCode,
} from './categories.js';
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
} from './errors.js';
