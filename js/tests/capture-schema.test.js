/**
 * Schema regression test for tests/fixtures/capture-golden.json.
 *
 * Verifies:
 *  - Top-level field set matches the expected capture report schema.
 *  - Each event's Object.keys matches the exact 13-field http event key list
 *    in order.
 *  - event.source is in ['node', 'browser'] (not equality to 'python').
 *  - event.status is a number or null.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const FIXTURE_PATH = join(__dirname, 'fixtures', 'capture-golden.json');

/**
 * The exact 13-field http event key list in the required order.
 * Matches the MUST-FIX #1 key order: no redirect_to (all-http fixture without
 * redirects uses the 13-field set without redirect_to).
 */
const HTTP_EVENT_KEYS = [
  'sequence',
  'url',
  'method',
  'resource_type',
  'status',
  'request_header_names',
  'request_content_type',
  'request_body_fields',
  'source',
  'started_at',
  'response_content_type',
  'response_body_fields',
  'updated_at',
];

/**
 * The expected top-level fields of a capture report.
 */
const TOP_LEVEL_FIELDS = new Set([
  'created_at',
  'source',
  'note',
  'privacy',
  'truncated',
  'candidates',
  'events',
  'capture_state',
  'capture_errors',
]);

test('capture-golden.json top-level field set is correct', () => {
  const data = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  const actualKeys = new Set(Object.keys(data));

  for (const field of TOP_LEVEL_FIELDS) {
    assert.ok(actualKeys.has(field), `Top-level field '${field}' is missing`);
  }

  for (const field of actualKeys) {
    assert.ok(TOP_LEVEL_FIELDS.has(field), `Unexpected top-level field '${field}'`);
  }
});

test('capture-golden.json each event has exactly the 13-field http event key list in order', () => {
  const data = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  const events = data.events;

  assert.ok(Array.isArray(events), 'events must be an array');
  assert.ok(events.length >= 3, 'fixture must have at least 3 events');

  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    const keys = Object.keys(event);

    assert.deepEqual(
      keys,
      HTTP_EVENT_KEYS,
      `Event ${i + 1} (sequence ${event.sequence}) key order mismatch.\n` +
        `  Expected: ${JSON.stringify(HTTP_EVENT_KEYS)}\n` +
        `  Actual:   ${JSON.stringify(keys)}`
    );
  }
});

test('capture-golden.json event.source is node or browser (not python)', () => {
  const data = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  const valid = new Set(['node', 'browser']);

  for (const event of data.events) {
    assert.ok(
      valid.has(event.source),
      `event.source '${event.source}' is not in ['node', 'browser']`
    );
    assert.notEqual(event.source, 'python', "event.source must not be 'python'");
  }
});

test('capture-golden.json event.status is number or null', () => {
  const data = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));

  for (const event of data.events) {
    const { status } = event;
    assert.ok(
      status === null || typeof status === 'number',
      `event.status must be number or null, got ${JSON.stringify(status)} (sequence ${event.sequence})`
    );
  }
});
