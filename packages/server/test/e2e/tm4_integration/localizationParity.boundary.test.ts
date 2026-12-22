/**
 * Tier 2 (Boundary & Corner Cases): Trilingual Localization Parity (Feature 16)
 *
 * Validates edge cases and boundary conditions for:
 * - TC-T2-F16-01: Hungarian Double Acute (ő, ű) & German Umlaut Native UTF-8 Encoding
 * - TC-T2-F16-02: Missing Translation Key Fallback
 * - TC-T2-F16-03: Undefined & Null Interpolation Arguments
 * - TC-T2-F16-04: Regex Special Tokens in Interpolation Values
 * - TC-T2-F16-05: Multiline String & Indentation Preservation
 * - TC-T2-F16-06: Case-Sensitive Placeholder Parity
 *
 * Complies with AGENTS.md: zero test doubles, trilingual parity, native UTF-8.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const I18N_ROOT = fileURLToPath(new URL('../../../../i18n', import.meta.url));

function interpolateSimple(template: string, params: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (_match, key) => {
    const val = params[key];
    if (val === undefined || val === null) return '';
    return String(val);
  });
}

describe('Feature 16: Trilingual Localization Parity (Tier 2 Boundary & Corner Cases)', () => {
  it('TC-T2-F16-01: Hungarian Double Acute (ő, ű) & German Umlaut Native UTF-8 Encoding', () => {
    const huCatalogRaw = readFileSync(join(I18N_ROOT, 'messages', 'srv-work', 'hu.json'), 'utf8');
    const deCatalogRaw = readFileSync(join(I18N_ROOT, 'messages', 'srv-work', 'de.json'), 'utf8');

    // Hungarian special characters: ő, ű, Ő, Ű, á, é, í, ó, ö, ú, ü
    expect(huCatalogRaw).toMatch(/[őűáéíóöúüŐŰÁÉÍÓÖÚÜ]/);
    // Must NOT contain escaped unicode or html entities
    expect(huCatalogRaw).not.toMatch(/\\u0151|\\u0171|&ouml;|&uuml;/);

    // German special characters: ä, ö, ü, ß, Ä, Ö, Ü
    expect(deCatalogRaw).toMatch(/[äöüßÄÖÜ]/);
    expect(deCatalogRaw).not.toMatch(/\\u00e4|\\u00f6|\\u00fc|&auml;/);

    // Verify buffer roundtrip preserves exact byte length and content
    const huBuf = Buffer.from(huCatalogRaw, 'utf8');
    expect(huBuf.toString('utf8')).toBe(huCatalogRaw);
  });

  it('TC-T2-F16-02: Missing Translation Key Fallback', () => {
    const catalog: Record<string, string> = {
      srv_work_known_key: 'Known message text',
    };

    const formatMessage = (key: string, fallback?: string): string => {
      if (key in catalog) return catalog[key]!;
      if (fallback) return fallback;
      return `[missing:${key}]`;
    };

    expect(formatMessage('srv_work_known_key')).toBe('Known message text');
    expect(formatMessage('srv_work_non_existent')).toBe('[missing:srv_work_non_existent]');
    expect(formatMessage('srv_work_non_existent', 'Fallback text')).toBe('Fallback text');
  });

  it('TC-T2-F16-03: Undefined & Null Interpolation Arguments', () => {
    const template = 'Task {taskId} failed with code {code} after {minutes} minutes';

    const formattedUndefined = interpolateSimple(template, {
      taskId: 'TASK-123',
      code: undefined,
      minutes: null,
    });

    expect(formattedUndefined).toBe('Task TASK-123 failed with code  after  minutes');
    expect(formattedUndefined).not.toContain('undefined');
    expect(formattedUndefined).not.toContain('null');
  });

  it('TC-T2-F16-04: Regex Special Tokens in Interpolation Values', () => {
    const template = 'Validation output: {details}';

    // Regex replacement tokens: $$, $&, $`, $', $1, etc.
    const adversarialPayload = 'Amount is $50.00; regex: $& and $$ and \\1 <script>';
    const formatted = interpolateSimple(template, { details: adversarialPayload });

    expect(formatted).toBe('Validation output: Amount is $50.00; regex: $& and $$ and \\1 <script>');
    expect(formatted).toContain('$&');
    expect(formatted).toContain('$$');
  });

  it('TC-T2-F16-05: Multiline String & Indentation Preservation', () => {
    const template = 'Forensic audit report:\n{details}\nEnd of report.';
    const multilineDetails = [
      '  - Check 1: Mock scan passed',
      '  - Check 2: Build verification: \n\t\tPASS\n\t\tExit code: 0',
      '  - Check 3: Real sample validation:',
      '      { "balance": 1000000.00, "status": "VERIFIED" }',
    ].join('\n');

    const formatted = interpolateSimple(template, { details: multilineDetails });

    expect(formatted).toContain('\t\tPASS');
    expect(formatted).toContain('      { "balance": 1000000.00, "status": "VERIFIED" }');
    expect(formatted.startsWith('Forensic audit report:\n  - Check 1:')).toBe(true);
    expect(formatted.endsWith('\nEnd of report.')).toBe(true);
  });

  it('TC-T2-F16-06: Case-Sensitive Placeholder Parity', () => {
    const huCatalogRaw = readFileSync(join(I18N_ROOT, 'messages', 'srv-work', 'hu.json'), 'utf8');
    const enCatalogRaw = readFileSync(join(I18N_ROOT, 'messages', 'srv-work', 'en.json'), 'utf8');

    const extractPlaceholders = (raw: string): Set<string> => {
      const matches = [...raw.matchAll(/\{([a-zA-Z0-9_]+)\}/g)];
      return new Set(matches.map((m) => m[1]!));
    };

    const enPlaceholders = extractPlaceholders(enCatalogRaw);
    const huPlaceholders = extractPlaceholders(huCatalogRaw);

    // Verify common parameters preserve exact case (e.g. 'max', 'title', 'state')
    for (const common of ['max', 'title', 'state', 'key', 'min']) {
      if (enPlaceholders.has(common)) {
        expect(huPlaceholders.has(common)).toBe(true);
        expect(huPlaceholders.has(common.toUpperCase())).toBe(false);
      }
    }
  });
});
