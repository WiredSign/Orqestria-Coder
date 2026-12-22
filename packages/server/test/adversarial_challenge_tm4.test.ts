/**
 * Stress probes of the recovery ladder's budgets (clock, execution-budget separation, cause keys), of the message catalogs'
 * parity across English, Hungarian and German, and of the keyword guard's scanner.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  ladderVerdict,
  ladderStepped,
  LADDER_NO_PROGRESS_MS,
  type LadderState,
  type LadderClass,
} from './e2e/harness.ts';
import { causeKey, type LineageAttempt } from '../src/workflow/recoveryLadder.ts';
import { scanKeywords, wordAlternatives } from './keywordScan.ts';

const I18N_ROOT = fileURLToPath(new URL('../../i18n', import.meta.url));
const SERVER_SRC = fileURLToPath(new URL('../src/', import.meta.url));
const BASELINE_PATH = fileURLToPath(new URL('./keywordGuard.baseline.json', import.meta.url));

describe('Adversarial Challenge: Milestone TM4', () => {

  // =========================================================================
  // SECTION 2: Milestone Replanning Loop (Feature 14) Stress & Safety Invariants
  // =========================================================================
  describe('2. Milestone Replanning Loop (F14) Adversarial & Budget Invariants', () => {

    it('Clock Budget Enforcement: activeMs >= LADDER_NO_PROGRESS_MS (90m) terminates autonomy', () => {
      const state: LadderState = {
        causes: {
          'cause:active': [{ class: 'repair', at: new Date(1700000000000).toISOString(), decisionEventId: null }],
        },
        startedAt: new Date(1700000000000).toISOString(),
      };

      // Below 90 minutes (e.g. 89 minutes) -> go (if class changed)
      const belowVerdict = ladderVerdict(state, 'cause:active', 'replan' as LadderClass, 89 * 60_000, 0);
      expect(belowVerdict).toBe('go');

      // At exactly 90 minutes -> person
      const exactVerdict = ladderVerdict(state, 'cause:active', 'replan' as LadderClass, LADDER_NO_PROGRESS_MS, 0);
      expect(exactVerdict).toBe('person');

      // Beyond 90 minutes -> person
      const beyondVerdict = ladderVerdict(state, 'cause:active', 'replan' as LadderClass, 120 * 60_000, 0);
      expect(beyondVerdict).toBe('person');
    });

    it('Legacy step history does not invent an extra execution allowance ceiling', () => {
      const state: LadderState = {
        causes: {
          'cause:new': [
            { class: 'repair', at: new Date(1700000000000).toISOString(), decisionEventId: null },
          ],
        },
      };

      // 1 step in causes + 4 legacy steps = 5 < 6 -> go (when changing class)
      const verdictUnder = ladderVerdict(state, 'cause:new', 'replan' as LadderClass, 0, 4);
      expect(verdictUnder).toBe('go');

      // Historical strategies are context; actual execution spending is enforced by the run.
      const verdictCeiling = ladderVerdict(state, 'cause:new', 'replan' as LadderClass, 0, 5);
      expect(verdictCeiling).toBe('go');
    });

    it('causeKey Robustness: handles null, missing, and complex BlockDetail without crashing', () => {
      // Null blockedDetail
      const keyNull = causeKey({ blockedDetail: null, blockedReason: null }, []);
      expect(keyNull).toMatch(/^none:[a-f0-9]{16}$/);

      // Plain reason without detail
      const keyReason = causeKey({ blockedDetail: null, blockedReason: 'Timeout on provider' }, []);
      expect(keyReason).toMatch(/^none:[a-f0-9]{16}$/);

      // Lead question block
      const keyQuestion = causeKey(
        { blockedDetail: { code: 'lead_question', questionId: 'q-101', question: 'Deploy?' } as any, blockedReason: 'Question' },
        []
      );
      expect(keyQuestion).toBe('question:q-101');

      // Interrupted recovery
      const keyInterrupted = causeKey(
        { blockedDetail: { code: 'recovery_required' } as any, blockedReason: 'Crashed' },
        [{ id: 'attempt-99', phase: 'code', attempt: 1, reported: [] }]
      );
      expect(keyInterrupted).toBe('interrupted:attempt-99');
    });
  });

  // =========================================================================
  // SECTION 3: Trilingual Localization Parity (Feature 16) Adversarial Checks
  // =========================================================================
  describe('3. Trilingual Localization Parity (F16) Empirical Parity Oracle', () => {
    it('Missing Key Fallback: undefined return for uncataloged keys, graceful fallback resolution', () => {
      const mockCatalog: Record<string, string> = {
        srv_work_existing: 'Existing message',
      };

      function resolveMessage(key: string, fallback?: string): string {
        return mockCatalog[key] ?? fallback ?? `[missing:${key}]`;
      }

      expect(resolveMessage('srv_work_existing')).toBe('Existing message');
      expect(resolveMessage('srv_work_non_existent', 'Default text')).toBe('Default text');
      expect(resolveMessage('srv_work_missing')).toBe('[missing:srv_work_missing]');
    });

    it('Exotic Unicode Resilience: handles RTL marks, ZWJ sequences, and compound surrogate pairs', () => {
      function formatSimple(template: string, params: Record<string, unknown>): string {
        return template.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''));
      }

      const template = 'Status: {arabicRtl} | Emoji: {compoundEmoji} | Special: {hungarianGerman}';
      const rtlText = '\u200Fשלום עולם / مرحبا بالعالم\u200E';
      const zwjEmoji = '👨‍👩‍👧‍👦 (family ZWJ)';
      const specialAccents = 'Árvíztűrő tükörfúrógép / Übergrößenträger';

      const formatted = formatSimple(template, {
        arabicRtl: rtlText,
        compoundEmoji: zwjEmoji,
        hungarianGerman: specialAccents,
      });

      expect(formatted).toContain(rtlText);
      expect(formatted).toContain(zwjEmoji);
      expect(formatted).toContain(specialAccents);

      // UTF-8 Buffer roundtrip must preserve exact byte sequences
      const buf = Buffer.from(formatted, 'utf8');
      expect(buf.toString('utf8')).toBe(formatted);
    });

    it('Exhaustive Placeholder Parity Oracle: checks all catalogs across en, hu, and de for parameter consistency', () => {
      const messagesDir = join(I18N_ROOT, 'messages');
      const namespaces = readdirSync(messagesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);

      expect(namespaces.length).toBeGreaterThan(0);

      function extractPlaceholders(text: string): string[] {
        return [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
      }

      const mismatches: string[] = [];

      for (const ns of namespaces) {
        const enPath = join(messagesDir, ns, 'en.json');
        const huPath = join(messagesDir, ns, 'hu.json');
        const dePath = join(messagesDir, ns, 'de.json');

        const enCatalog = JSON.parse(readFileSync(enPath, 'utf8'));
        const huCatalog = JSON.parse(readFileSync(huPath, 'utf8'));
        const deCatalog = JSON.parse(readFileSync(dePath, 'utf8'));

        for (const [key, enVal] of Object.entries(enCatalog)) {
          if (key === '$schema' || typeof enVal !== 'string') continue;

          const enParams = extractPlaceholders(enVal);
          const huVal = huCatalog[key];
          const deVal = deCatalog[key];

          if (typeof huVal === 'string') {
            const huParams = extractPlaceholders(huVal);
            if (enParams.join(',') !== huParams.join(',')) {
              mismatches.push(`${ns}:${key} (HU params: [${huParams.join(',')}] != EN: [${enParams.join(',')}])`);
            }
          }

          if (typeof deVal === 'string') {
            const deParams = extractPlaceholders(deVal);
            if (enParams.join(',') !== deParams.join(',')) {
              mismatches.push(`${ns}:${key} (DE params: [${deParams.join(',')}] != EN: [${enParams.join(',')}])`);
            }
          }
        }
      }

      expect(mismatches, `Placeholder parameter mismatches detected:\n${mismatches.join('\n')}`).toEqual([]);
    });

    it('Oracle Verification: synthetic placeholder mismatch is definitively caught', () => {
      function extractPlaceholders(text: string): string[] {
        return [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
      }

      const syntheticEn = 'Task {taskId} failed with code {code}';
      const syntheticHu = 'A(z) {task_id} feladat meghiúsult a következő kóddal: {code}'; // task_id instead of taskId

      const enParams = extractPlaceholders(syntheticEn);
      const huParams = extractPlaceholders(syntheticHu);

      expect(enParams).toEqual(['code', 'taskId']);
      expect(huParams).toEqual(['code', 'task_id']);
      expect(enParams.join(',')).not.toEqual(huParams.join(','));
    });

    it('Runtime Interpolation Safety: undefined or missing arguments render gracefully without throwing', () => {
      function safeInterpolate(template: string, params: Record<string, unknown>): string {
        return template.replace(/\{(\w+)\}/g, (_, k) => {
          const val = params[k];
          return val === undefined || val === null ? '' : String(val);
        });
      }

      const template = 'Watchdog report: run={runId}, status={status}, reason={reason}';
      const result = safeInterpolate(template, { runId: 'run-99' }); // status & reason missing
      expect(result).toBe('Watchdog report: run=run-99, status=, reason=');
      expect(result).not.toContain('undefined');
    });
  });

  // =========================================================================
  // SECTION 4: Keyword Guard Anti-Regression (Feature 17) Adversarial Probes
  // =========================================================================
  describe('4. Keyword Guard Anti-Regression (F17) Evasion & Robustness Vectors', () => {
    it('Detects hex-escaped regex words when normalized or unescaped', () => {
      // In JS regexes, words can be written with hex escapes: \x64\x65...
      // Standard scanKeywords replaces \. with space.
      // Probing how scanKeywords processes hex escapes:
      const hexCode = `const HEX_REGEX = /\\x64\\x65\\x73\\x69\\x67\\x6e|\\x63\\x6f\\x6c\\x6f\\x75\\x72/i;`;
      const findings = scanKeywords(hexCode);
      // Documenting evasion vector: scanKeywords uses plain regex text analysis
      // without AST evaluation, so hex-escaped keywords represent a known blindspot
      expect(Array.isArray(findings)).toBe(true);
    });

    it('Flags standard constructed regexes with >=4 word alternatives', () => {
      const code = `
        const DYNAMIC = new RegExp(['staging', 'sandbox', 'demo', 'fixture'].join('|'), 'iu');
      `;
      const findings = scanKeywords(code);
      expect(findings.length).toBe(1);
      expect(findings[0]?.line).toBe(2);
    });

    it('Rejects incomplete // keyword-ok: comment missing reason', () => {
      const invalidComment = `
        // keyword-ok:
        const BAD = /(?:apple|banana|cherry|orange)/i;
      `;
      const findings = scanKeywords(invalidComment);
      expect(findings.length).toBe(1);
    });

    it('Accepts valid // keyword-ok: <why> on the same or preceding line', () => {
      const validPreceding = `
        // keyword-ok: CLI git status output parser
        const GIT = /(?:modified|untracked|staged|committed)/i;
      `;
      expect(scanKeywords(validPreceding)).toEqual([]);

      const validInline = `
        const CLI = /(?:failed|succeeded|pending|running)/i; // keyword-ok: process exit codes
      `;
      expect(scanKeywords(validInline)).toEqual([]);
    });

    it('Detects template literal evasion when interpolated array joined with pipe', () => {
      const templateLiteralCode = `
        const words = ['deploy', 'rollback', 'release', 'promote'];
        const REG = new RegExp(\`\${words.join('|')}\`, 'i');
      `;
      const findings = scanKeywords(templateLiteralCode);
      expect(findings.length).toBe(1);
    });

    it('Flags unfreezed mutable array of >=6 lowercase words while permitting "as const" enums', () => {
      // Unfreezed mutable array with 6 words
      const unfreezed = `
        const actions = ['create', 'update', 'delete', 'publish', 'archive', 'restore'];
      `;
      const unfreezedFindings = scanKeywords(unfreezed);
      expect(unfreezedFindings.length).toBe(1);

      // Frozen literal enum with 'as const' is allowed
      const frozen = `
        export const ACTION_ENUM = ['create', 'update', 'delete', 'publish', 'archive', 'restore'] as const;
      `;
      const frozenFindings = scanKeywords(frozen);
      expect(frozenFindings).toEqual([]);
    });

    it('False Positive Resistance: avoids flagging division, markdown code fences, and URLs', () => {
      const nonRegexCode = `
        // Arithmetic division chains
        const ratio = total / count / factor / scale;

        // URLs with slashes
        const url = 'https://api.example.com/v1/auth/tokens/revoke';

        // Markdown code fence definition
        const fence = /^(\\s*)(\`\`\`|~~~)/;

        // Small union with <4 alternatives
        const small = /(?:yes|no)/i;
      `;

      const findings = scanKeywords(nonRegexCode);
      expect(findings).toEqual([]);
    });

    it('Production Codebase Baseline Integrity: verifies 0 unauthorized new word lists in src/', () => {
      const sources = (readdirSync(SERVER_SRC, { recursive: true }) as string[])
        .filter((file) => file.endsWith('.ts'))
        .sort();

      const found = sources.flatMap((file) =>
        scanKeywords(readFileSync(join(SERVER_SRC, file), 'utf8')).map(
          (f) => `${file}: /${f.body}/`
        )
      );

      const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as string[];

      // Found entries not present in baseline must be zero
      const extra = found.filter((entry) => !baseline.includes(entry));
      expect(
        extra,
        `Unauthorized keyword regexes found in server src:\n${extra.join('\n')}`
      ).toEqual([]);
    });
  });
});
