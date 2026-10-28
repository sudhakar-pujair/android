/**
 * Cross-platform marker cleanup (Windows, macOS, Linux).
 *
 * Removes the attempt and payment marker files so the next run starts fresh.
 * Replaces the Unix-only `rm -f` previously used in the npm "clean" script.
 * Missing files are ignored; any other error is reported but non-fatal.
 */

import fs from 'node:fs';

const TARGETS = ['srivani-attempt.json', 'srivani-payment.json'];

let removed = 0;
for (const f of TARGETS) {
  try {
    fs.unlinkSync(f);
    process.stdout.write(`Deleted ${f}\n`);
    removed += 1;
  } catch (err) {
    if (err.code === 'ENOENT') continue; // already absent — nothing to do
    process.stderr.write(`Could not delete ${f}: ${err.message}\n`);
  }
}

process.stdout.write(removed > 0 ? 'Markers cleared.\n' : 'No markers to clear.\n');
