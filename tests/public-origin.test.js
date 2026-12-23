import test from 'node:test';
import assert from 'node:assert/strict';
import { publicOrigin } from '../src/public-origin.js';

test('uses configured public domain for a locally forwarded request', () => {
  assert.equal(publicOrigin({ protocol: 'http', host: '127.0.0.1:3033' }, 'https://example.org'), 'https://example.org');
});

test('uses one canonical domain across aliases and forwarded HTTP', () => {
  assert.equal(publicOrigin({ protocol: 'http', host: 'www.example.org' }, 'https://example.org'), 'https://example.org');
});

test('keeps local development URLs', () => {
  assert.equal(publicOrigin({ protocol: 'http', host: 'localhost:3000' }, 'http://localhost:3000'), 'http://localhost:3000');
});

test('uses an incoming public host when developing with a local origin', () => {
  assert.equal(publicOrigin({ protocol: 'https', host: 'example.org' }, 'http://localhost:3000'), 'https://example.org');
});
