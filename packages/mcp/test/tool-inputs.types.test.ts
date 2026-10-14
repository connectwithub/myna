import type {
  MarkReadInput,
  SendAudioInput,
  SendContactsInput,
  SendCtaUrlInput,
  SendDocumentInput,
  SendImageInput,
  SendInputBase,
  SendListInput,
  SendLocationInput,
  SendReactionInput,
  SendReplyButtonsInput,
  SendStickerInput,
  SendTemplateInput,
  SendTextInput,
  SendVideoInput,
  TemplateButtonInput,
  TemplateHeaderInput,
} from '@mynakit/cloud-api';
import { describe, expectTypeOf, it } from 'vitest';
import type { toSendBase } from '../src/tools/inputs.js';
import type {
  toMarkReadInput,
  toSendAudioInput,
  toSendContactsInput,
  toSendCtaUrlInput,
  toSendDocumentInput,
  toSendImageInput,
  toSendListInput,
  toSendLocationInput,
  toSendReactionInput,
  toSendReplyButtonsInput,
  toSendStickerInput,
  toSendTemplateInput,
  toSendTextInput,
  toSendVideoInput,
  toTemplateButton,
  toTemplateHeader,
} from '../src/tools/messages.js';

/** Every key of every member of a union, unlike `keyof`, which keeps only the shared ones. */
type AllKeys<T> = T extends unknown ? keyof T : never;

// Checked by `pnpm typecheck`: a mapper must produce the helper's input, and
// reach every key of it, `recipient` included, so no option of the helper is
// silently missing. Each case also shows that a mapper which drops one key
// fails the check.

describe('the recipient fields', () => {
  it('map to cloud-api’s target: a phone in to or a user id in recipient, never both', () => {
    type Base = ReturnType<typeof toSendBase>;
    expectTypeOf<Base>().toEqualTypeOf<SendInputBase>();
    expectTypeOf<AllKeys<Base>>().toEqualTypeOf<'to' | 'recipient' | 'replyTo' | 'callbackData'>();
    expectTypeOf<{ to: string }>().toExtend<Base>();
    expectTypeOf<{ recipient: string }>().toExtend<Base>();
    expectTypeOf<{ to: string; recipient: string }>().not.toExtend<Base>();
    expectTypeOf<{ replyTo: string }>().not.toExtend<Base>();
  });
});

describe('send tool mappers', () => {
  it('map send_text to every field of SendTextInput', () => {
    type Mapped = ReturnType<typeof toSendTextInput>;
    expectTypeOf<Mapped>().toExtend<SendTextInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<AllKeys<SendTextInput>>();
    type WithoutPreviewUrl = Exclude<AllKeys<Mapped>, 'previewUrl'>;
    // @ts-expect-error a mapper that drops previewUrl does not reach every key
    expectTypeOf<WithoutPreviewUrl>().toEqualTypeOf<AllKeys<SendTextInput>>();
  });

  it('map send_template to every field of SendTemplateInput', () => {
    type Mapped = ReturnType<typeof toSendTemplateInput>;
    expectTypeOf<Mapped>().toExtend<SendTemplateInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<AllKeys<SendTemplateInput>>();
    type WithoutComponents = Exclude<AllKeys<Mapped>, 'components'>;
    // @ts-expect-error a mapper that drops components does not reach every key
    expectTypeOf<WithoutComponents>().toEqualTypeOf<AllKeys<SendTemplateInput>>();
    type WithoutButtons = Exclude<AllKeys<Mapped>, 'buttons'>;
    // @ts-expect-error a mapper that drops buttons does not reach every key
    expectTypeOf<WithoutButtons>().toEqualTypeOf<AllKeys<SendTemplateInput>>();
  });

  it('map send_image to every field of SendImageInput', () => {
    type Mapped = ReturnType<typeof toSendImageInput>;
    expectTypeOf<Mapped>().toExtend<SendImageInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<AllKeys<SendImageInput>>();
    type WithoutCaption = Exclude<AllKeys<Mapped>, 'caption'>;
    // @ts-expect-error a mapper that drops caption does not reach every key
    expectTypeOf<WithoutCaption>().toEqualTypeOf<AllKeys<SendImageInput>>();
  });

  it('map send_video to every field of SendVideoInput', () => {
    type Mapped = ReturnType<typeof toSendVideoInput>;
    expectTypeOf<Mapped>().toExtend<SendVideoInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<AllKeys<SendVideoInput>>();
    type WithoutCaption = Exclude<AllKeys<Mapped>, 'caption'>;
    // @ts-expect-error a mapper that drops caption does not reach every key
    expectTypeOf<WithoutCaption>().toEqualTypeOf<AllKeys<SendVideoInput>>();
  });

  it('map send_document to every field of SendDocumentInput', () => {
    type Mapped = ReturnType<typeof toSendDocumentInput>;
    expectTypeOf<Mapped>().toExtend<SendDocumentInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<AllKeys<SendDocumentInput>>();
    type WithoutFilename = Exclude<AllKeys<Mapped>, 'filename'>;
    // @ts-expect-error a mapper that drops filename does not reach every key
    expectTypeOf<WithoutFilename>().toEqualTypeOf<AllKeys<SendDocumentInput>>();
  });

  it('map send_audio to every field of SendAudioInput', () => {
    type Mapped = ReturnType<typeof toSendAudioInput>;
    expectTypeOf<Mapped>().toExtend<SendAudioInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<AllKeys<SendAudioInput>>();
    type WithoutVoice = Exclude<AllKeys<Mapped>, 'voice'>;
    // @ts-expect-error a mapper that drops voice does not reach every key
    expectTypeOf<WithoutVoice>().toEqualTypeOf<AllKeys<SendAudioInput>>();
  });

  it('map send_sticker to every field of SendStickerInput', () => {
    type Mapped = ReturnType<typeof toSendStickerInput>;
    expectTypeOf<Mapped>().toExtend<SendStickerInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<AllKeys<SendStickerInput>>();
    type WithoutLink = Exclude<AllKeys<Mapped>, 'link'>;
    // @ts-expect-error a mapper that drops the link does not reach every key
    expectTypeOf<WithoutLink>().toEqualTypeOf<AllKeys<SendStickerInput>>();
  });

  it('map send_reply_buttons to every field of SendReplyButtonsInput', () => {
    type Mapped = ReturnType<typeof toSendReplyButtonsInput>;
    expectTypeOf<Mapped>().toExtend<SendReplyButtonsInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<AllKeys<SendReplyButtonsInput>>();
    type WithoutFooter = Exclude<AllKeys<Mapped>, 'footer'>;
    // @ts-expect-error a mapper that drops the footer does not reach every key
    expectTypeOf<WithoutFooter>().toEqualTypeOf<AllKeys<SendReplyButtonsInput>>();
  });

  it('map send_list to every field of SendListInput', () => {
    type Mapped = ReturnType<typeof toSendListInput>;
    expectTypeOf<Mapped>().toExtend<SendListInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<AllKeys<SendListInput>>();
    type WithoutHeader = Exclude<AllKeys<Mapped>, 'header'>;
    // @ts-expect-error a mapper that drops the header does not reach every key
    expectTypeOf<WithoutHeader>().toEqualTypeOf<AllKeys<SendListInput>>();
  });

  it('map send_cta_url to every field of SendCtaUrlInput', () => {
    type Mapped = ReturnType<typeof toSendCtaUrlInput>;
    expectTypeOf<Mapped>().toExtend<SendCtaUrlInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<AllKeys<SendCtaUrlInput>>();
    type WithoutDisplayText = Exclude<AllKeys<Mapped>, 'displayText'>;
    // @ts-expect-error a mapper that drops displayText does not reach every key
    expectTypeOf<WithoutDisplayText>().toEqualTypeOf<AllKeys<SendCtaUrlInput>>();
  });

  it('map send_reaction to every field of SendReactionInput, which has no replyTo', () => {
    type Mapped = ReturnType<typeof toSendReactionInput>;
    expectTypeOf<Mapped>().toExtend<SendReactionInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<AllKeys<SendReactionInput>>();
    type WithoutEmoji = Exclude<AllKeys<Mapped>, 'emoji'>;
    // @ts-expect-error a mapper that drops the emoji does not reach every key
    expectTypeOf<WithoutEmoji>().toEqualTypeOf<AllKeys<SendReactionInput>>();
  });

  it('map send_location to every field of SendLocationInput', () => {
    type Mapped = ReturnType<typeof toSendLocationInput>;
    expectTypeOf<Mapped>().toExtend<SendLocationInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<AllKeys<SendLocationInput>>();
    type WithoutAddress = Exclude<AllKeys<Mapped>, 'address'>;
    // @ts-expect-error a mapper that drops the address does not reach every key
    expectTypeOf<WithoutAddress>().toEqualTypeOf<AllKeys<SendLocationInput>>();
  });

  it('map send_contacts to every field of SendContactsInput', () => {
    type Mapped = ReturnType<typeof toSendContactsInput>;
    expectTypeOf<Mapped>().toExtend<SendContactsInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<AllKeys<SendContactsInput>>();
    type WithoutContacts = Exclude<AllKeys<Mapped>, 'contacts'>;
    // @ts-expect-error a mapper that drops the contacts does not reach every key
    expectTypeOf<WithoutContacts>().toEqualTypeOf<AllKeys<SendContactsInput>>();
  });

  it('map mark_read to every field of MarkReadInput', () => {
    type Mapped = ReturnType<typeof toMarkReadInput>;
    expectTypeOf<Mapped>().toExtend<MarkReadInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<keyof MarkReadInput>();
    type Reached = Exclude<AllKeys<Mapped>, 'typingIndicator'>;
    // @ts-expect-error a mapper that drops the typing indicator does not reach every key
    expectTypeOf<Reached>().toEqualTypeOf<keyof MarkReadInput>();
  });
});

describe('template value mappers', () => {
  it('map a header to a TemplateHeaderInput, and a button to a TemplateButtonInput', () => {
    expectTypeOf<ReturnType<typeof toTemplateHeader>>().toEqualTypeOf<TemplateHeaderInput>();
    expectTypeOf<ReturnType<typeof toTemplateButton>>().toEqualTypeOf<TemplateButtonInput>();
  });
});
