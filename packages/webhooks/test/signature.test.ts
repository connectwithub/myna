import { createHmac } from 'node:crypto';
import { MynaError } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import { computeSignature, verifySignature, WebhookSignatureError } from '../src/index.js';
import { constantTimeEqual } from '../src/signature.js';

const SECRET = 'test-app-secret';
const OTHER = 'next-app-secret';
const BODY = new TextEncoder().encode('{"object":"whatsapp_business_account","entry":[]}');

function hmac(body: Uint8Array | string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

describe('computeSignature', () => {
  it('is sha256= and the lowercase hex HMAC-SHA256 of the bytes', () => {
    const signature = computeSignature(BODY, SECRET);
    expect(signature).toBe(hmac(BODY, SECRET));
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it('signs a string as its UTF-8 bytes', () => {
    const text = '{"text":"é 😀"}';
    expect(computeSignature(text, SECRET)).toBe(
      computeSignature(new TextEncoder().encode(text), SECRET),
    );
  });
});

describe('verifySignature', () => {
  it('accepts the signature of the exact bytes', () => {
    expect(verifySignature(BODY, computeSignature(BODY, SECRET), SECRET)).toEqual({ ok: true });
  });

  it('accepts hex digits in upper case', () => {
    const upper = `sha256=${computeSignature(BODY, SECRET).slice(7).toUpperCase()}`;
    expect(verifySignature(BODY, upper, SECRET)).toEqual({ ok: true });
  });

  it('accepts a body signed with either of two secrets, and refuses a third', () => {
    const secrets = [SECRET, OTHER];
    expect(verifySignature(BODY, computeSignature(BODY, SECRET), secrets)).toEqual({ ok: true });
    expect(verifySignature(BODY, computeSignature(BODY, OTHER), secrets)).toEqual({ ok: true });
    expect(verifySignature(BODY, computeSignature(BODY, 'third'), secrets)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });

  it('refuses a missing header', () => {
    expect(verifySignature(BODY, undefined, SECRET)).toEqual({ ok: false, reason: 'missing' });
    expect(verifySignature(BODY, '', SECRET)).toEqual({ ok: false, reason: 'missing' });
  });

  it.each([
    ['a sha1 header', `sha1=${'a'.repeat(40)}`],
    ['63 hex digits', `sha256=${'a'.repeat(63)}`],
    ['65 hex digits', `sha256=${'a'.repeat(65)}`],
    ['non-hex digits', `sha256=${'g'.repeat(64)}`],
    ['two joined header values', `${hmac(BODY, SECRET)}, ${hmac(BODY, SECRET)}`],
    ['no prefix', 'a'.repeat(64)],
  ])('refuses %s as malformed', (_name, header) => {
    expect(verifySignature(BODY, header, SECRET)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses a well-formed signature of other bytes', () => {
    const reserialised = new TextEncoder().encode(
      '{ "object": "whatsapp_business_account", "entry": [] }',
    );
    expect(verifySignature(reserialised, computeSignature(BODY, SECRET), SECRET)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });

  it('checks only the bytes of a view into a larger buffer', () => {
    const backing = new Uint8Array(BODY.length + 8).fill(0x20);
    backing.set(BODY, 4);
    const view = backing.subarray(4, 4 + BODY.length);
    expect(verifySignature(view, computeSignature(BODY, SECRET), SECRET)).toEqual({ ok: true });
    expect(verifySignature(backing, computeSignature(BODY, SECRET), SECRET)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });

  it('accepts a Node Buffer as the body', () => {
    const buffer = Buffer.from(BODY);
    expect(verifySignature(buffer, computeSignature(BODY, SECRET), SECRET)).toEqual({ ok: true });
  });

  it('refuses everything when no secret is given', () => {
    expect(verifySignature(BODY, computeSignature(BODY, SECRET), [])).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });
});

describe('constantTimeEqual', () => {
  it('is true for equal strings', () => {
    expect(constantTimeEqual('verify-token', 'verify-token')).toBe(true);
  });

  it('is false for different strings of the same length', () => {
    expect(constantTimeEqual('verify-token', 'verify-tokeN')).toBe(false);
  });

  it('is false for strings of different lengths', () => {
    expect(constantTimeEqual('verify-token', 'verify-token-2')).toBe(false);
  });

  it('compares empty strings', () => {
    expect(constantTimeEqual('', '')).toBe(true);
    expect(constantTimeEqual('', 'x')).toBe(false);
  });
});

describe('WebhookSignatureError', () => {
  it.each(['missing', 'malformed', 'mismatch'] as const)(
    'carries the %s reason, is not retryable and is a MynaError',
    (reason) => {
      const error = new WebhookSignatureError(reason);
      expect(error).toBeInstanceOf(MynaError);
      expect(error.name).toBe('WebhookSignatureError');
      expect(error.reason).toBe(reason);
      expect(error.retryable).toBe(false);
      expect(error.message).toMatch(/X-Hub-Signature-256/);
    },
  );

  it('holds nothing but its reason and message', () => {
    const error = new WebhookSignatureError('mismatch');
    expect(Object.keys(error).sort()).toEqual(['name', 'reason', 'retryable']);
  });
});
