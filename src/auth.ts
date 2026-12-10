import { timingSafeEqual } from 'node:crypto';

type HeaderValue = string | string[] | undefined;

export type AuthHeaders = {
  authorization?: HeaderValue;
  'x-api-key'?: HeaderValue;
};

function firstHeader(value: HeaderValue): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function secretsMatch(expected: string, supplied: string | undefined): boolean {
  if (!expected || !supplied) return false;
  const expectedBytes = Buffer.from(expected, 'utf8');
  const suppliedBytes = Buffer.from(supplied, 'utf8');
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

export function hasPrivateApiKey(headers: AuthHeaders, expectedKey: string): boolean {
  const apiKey = firstHeader(headers['x-api-key']);
  return secretsMatch(expectedKey, apiKey);
}

