import { describe, expect, it } from 'vitest';
import { hasPrivateApiKey, secretsMatch } from './auth.js';

describe('private API authentication', () => {
  it('accepts an exact X-API-Key and rejects missing or incorrect keys', () => {
    expect(hasPrivateApiKey({ 'x-api-key': 'private-test-key' }, 'private-test-key')).toBe(true);
    expect(hasPrivateApiKey({}, 'private-test-key')).toBe(false);
    expect(hasPrivateApiKey({ 'x-api-key': 'wrong-key' }, 'private-test-key')).toBe(false);
    expect(hasPrivateApiKey({ 'x-api-key': 'private-test-key-extra' }, 'private-test-key')).toBe(false);
  });

  it('only accepts the private key in the X-API-Key header', () => {
    expect(hasPrivateApiKey({ 'x-api-key': 'private-test-key' }, 'private-test-key')).toBe(true);
    expect(hasPrivateApiKey({ authorization: 'Bearer private-test-key' }, 'private-test-key')).toBe(false);
  });

  it('does not treat an empty secret as valid', () => {
    expect(secretsMatch('', '')).toBe(false);
    expect(hasPrivateApiKey({ 'x-api-key': '' }, '')).toBe(false);
  });
});
