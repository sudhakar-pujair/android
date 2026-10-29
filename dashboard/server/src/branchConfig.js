/**
 * Small shared helpers that read a branch's srivani-config.json fresh from
 * disk. Kept in their own module so both apiRoutes.js and run.js can use
 * `webappUrlFor` without a circular import.
 */

import fs from 'node:fs';
import path from 'node:path';
import { BRANCHES, BranchError } from './config.js';

/** Read the raw srivani-config.json for a branch (throws on unknown branch). */
export function rawConfigFor(branch) {
  if (!(branch in BRANCHES)) {
    throw new BranchError(`invalid branch: '${branch}'`);
  }
  const configPath = path.join(BRANCHES[branch], 'srivani-config.json');
  return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
}

/** Read the sheet doc id fresh from a branch's config. */
export function docIdFor(branch) {
  return (rawConfigFor(branch).sheet || {}).doc;
}

/**
 * Read the Apps Script /exec web app URL fresh from a branch's config. Returns
 * undefined when the `sheet.webapp` key is absent (reservation not configured).
 */
export function webappUrlFor(branch) {
  return (rawConfigFor(branch).sheet || {}).webapp;
}
