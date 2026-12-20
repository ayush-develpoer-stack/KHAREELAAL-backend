import type { FactCheckStatus } from '../../models';
import { extractNumbers } from './dedupe';
import { missingNumbersIn, publicationDateNumbers } from './hardBlocks';
import { placesIn, type CategoryLite } from './topics';

/**
 * Automated claim cross-check for AI drafts.
 *
 * What it can honestly do: compare each claim the draft makes against the metadata of the sources
 * the claim cites (headline + feed teaser of rights-cleared sources, plus newsroom-verified editor
 * notes): are the claim's numbers and places present there? Is a source cited at all? Did the
 * sources disagree? It cannot read the full original articles, so a passing check is reported as
 * "partially verified" at most. "verified" is reserved for an editor's explicit action.
 */

export type ClaimCheck = 'supported' | 'partial' | 'unsupported' | 'conflict';

export interface CheckedClaim {
  text: string;
  type: string;
  sources: string[];
  check: ClaimCheck;
  detail: string;
}

export interface MaterialSource {
  name: string;
  /** May its text be used as the factual basis (licensed / official public)? */
  usable: boolean;
  text: string;
  /** The source's publication time (shown to the AI as "Published:"); a claim may state that date. */
  publishedAt?: Date | string | null;
}

export interface FactCheckInput {
  claims: { text: string; type: string; sources: number[] }[];
  /** Numbered material as sent to the AI (index 0 = [1]). */
  material: MaterialSource[];
  editorNotes: string;
  categories: CategoryLite[];
  sourcesConflict: boolean;
  sufficientInformation: boolean;
  sensitivity: string[];
}

export interface FactCheckResult {
  status: Exclude<FactCheckStatus, 'verified'>;
  claims: CheckedClaim[];
  notes: string[];
}

export function checkClaims(input: FactCheckInput): FactCheckResult {
  const claims: CheckedClaim[] = [];
  for (const c of input.claims) {
    const cited = [...new Set(c.sources)].filter((i) => i >= 1 && i <= input.material.length);
    const names = cited.map((i) => input.material[i - 1].name);
    const usableTexts = cited.filter((i) => input.material[i - 1].usable).map((i) => input.material[i - 1].text);
    const usableDates = cited.filter((i) => input.material[i - 1].usable).map((i) => input.material[i - 1].publishedAt);
    if (input.editorNotes) usableTexts.push(input.editorNotes);
    if (!cited.length) {
      claims.push({ text: c.text, type: c.type, sources: [], check: 'unsupported', detail: 'No source cited for this claim.' });
      continue;
    }
    if (!usableTexts.length) {
      claims.push({ text: c.text, type: c.type, sources: names, check: 'unsupported', detail: 'Cited only headline-only sources, whose content may not be used. Verify independently.' });
      continue;
    }
    const basis = usableTexts.join('\n');
    // A date written with a month name that equals a cited source's publication date is sourced too.
    const dateNumbers = publicationDateNumbers(c.text, usableDates);
    // Digits or value with its unit (1.5 लाख = 150000); a publication date counts as sourced too.
    const missingNumbers = missingNumbersIn(c.text, basis).filter((n) => !dateNumbers.has(n));
    const basisPlaces = placesIn(basis, input.categories);
    const missingPlaces = [...placesIn(c.text, input.categories)].filter((p) => !basisPlaces.has(p));
    const problems: string[] = [];
    if (missingNumbers.length) problems.push(`numbers not found in the cited source information: ${missingNumbers.join(', ')}`);
    if (missingPlaces.length) problems.push(`places not found in the cited source information: ${missingPlaces.join(', ')}`);
    if (problems.length) {
      claims.push({ text: c.text, type: c.type, sources: names, check: 'partial', detail: `Check: ${problems.join('; ')}.` });
    } else if (input.sourcesConflict && extractNumbers(c.text).length) {
      claims.push({ text: c.text, type: c.type, sources: names, check: 'conflict', detail: 'Sources in this story give different numbers. Confirm which figure is correct.' });
    } else {
      claims.push({ text: c.text, type: c.type, sources: names, check: 'supported', detail: 'Numbers and places match the cited source information (automated check of headline/summary only).' });
    }
  }

  const notes: string[] = [];
  const count = (k: ClaimCheck) => claims.filter((c) => c.check === k).length;
  if (!claims.length) notes.push('The draft listed no checkable claims. Review every fact manually.');
  else notes.push(`Automated claim check: ${count('supported')} matched source information, ${count('partial')} need checking, ${count('unsupported')} unsupported, ${count('conflict')} conflicting.`);

  let status: FactCheckResult['status'];
  if (input.sourcesConflict || count('conflict')) status = 'conflicting';
  else if (!input.sufficientInformation || !claims.length || count('unsupported') || input.sensitivity.length) status = 'needs_review';
  else if (count('supported')) status = 'partially_verified';
  else status = 'needs_review';
  if (input.sensitivity.length) notes.push(`Sensitive topic(s): ${input.sensitivity.join(', ')}. Human review is mandatory.`);
  return { status, claims, notes };
}
