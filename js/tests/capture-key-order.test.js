/**
 * Tests for MUST-FIX #1: response_record key insertion order.
 *
 * Verifies that:
 *   1. Without a Location header, redirect_to is absent and response fields
 *      appear in the correct order.
 *   2. With a Location header, Object.keys order has response_body_fields
 *      BEFORE redirect_to BEFORE updated_at.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request_record, response_record } from '../src/collectPaymentApi.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal request row for testing. */
function makeRow() {
  return request_record(
    'https://tirupatibalaji.ap.gov.in/dms/test',
    'POST',
    'fetch',
    { 'content-type': 'application/json', accept: 'application/json' },
    '{"foo":"bar"}',
    1
  );
}

// ---------------------------------------------------------------------------
// Test 1 — response_record without Location header
// ---------------------------------------------------------------------------

test('response_record without Location: redirect_to absent, response fields in correct order', () => {
  const row = makeRow();
  response_record(row, 200, { 'content-type': 'application/json' }, '{"ok":true}');

  // redirect_to must NOT be present when there is no Location header.
  assert.equal('redirect_to' in row, false, 'redirect_to should be absent when no Location header');

  // Check that the three response fields are present.
  const keys = Object.keys(row);
  assert.ok(keys.includes('status'), 'status must be present');
  assert.ok(keys.includes('response_content_type'), 'response_content_type must be present');
  assert.ok(keys.includes('response_body_fields'), 'response_body_fields must be present');
  assert.ok(keys.includes('updated_at'), 'updated_at must be present');

  // Verify relative order: status < response_content_type < response_body_fields < updated_at
  const iStatus = keys.indexOf('status');
  const iContentType = keys.indexOf('response_content_type');
  const iBodyFields = keys.indexOf('response_body_fields');
  const iUpdatedAt = keys.indexOf('updated_at');

  assert.ok(iStatus < iContentType, 'status must come before response_content_type');
  assert.ok(iContentType < iBodyFields, 'response_content_type must come before response_body_fields');
  assert.ok(iBodyFields < iUpdatedAt, 'response_body_fields must come before updated_at');

  // Verify status value.
  assert.equal(row.status, 200);
});

// ---------------------------------------------------------------------------
// Test 2 — response_record WITH Location header
// ---------------------------------------------------------------------------

test('response_record WITH Location header: response_body_fields before redirect_to before updated_at', () => {
  const row = makeRow();
  response_record(
    row,
    302,
    {
      'content-type': 'text/html',
      location: 'https://tirupatibalaji.ap.gov.in/pg/sendWLPGRequest.jsp?payload=abc123',
    },
    null
  );

  // redirect_to MUST be present.
  assert.ok('redirect_to' in row, 'redirect_to must be present when Location header is provided');

  const keys = Object.keys(row);

  const iBodyFields = keys.indexOf('response_body_fields');
  const iRedirectTo = keys.indexOf('redirect_to');
  const iUpdatedAt = keys.indexOf('updated_at');

  // MUST-FIX #1: response_body_fields -> redirect_to -> updated_at (strict order).
  assert.ok(
    iBodyFields < iRedirectTo,
    `response_body_fields (index ${iBodyFields}) must come BEFORE redirect_to (index ${iRedirectTo})`
  );
  assert.ok(
    iRedirectTo < iUpdatedAt,
    `redirect_to (index ${iRedirectTo}) must come BEFORE updated_at (index ${iUpdatedAt})`
  );

  // Verify values.
  assert.equal(row.status, 302);
  assert.ok(typeof row.redirect_to === 'string', 'redirect_to must be a string');
  assert.ok(row.updated_at.endsWith('+00:00'), 'updated_at must end with +00:00');
});
