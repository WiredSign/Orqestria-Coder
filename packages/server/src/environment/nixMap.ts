/**
 * Neutral needs → packages of the pinned nixpkgs (spec section 6.1). The tables hold the versions
 * this revision has (read from it on 2026-11-05); a range takes the highest that fits, no range the
 * long-term default. Any other name is the package of that name, or the `nix` hint.
 */
import type { ToolRequirement } from './requirements.ts';
import { satisfies } from './requirements.ts';

const REV = '4ad2eda5f89410d94c57449a70d08935d9bbb4f6';
/** nixpkgs-26.05-darwin; sha256 of the unpacked tarball (nix-prefetch-url --unpack). */
export const NIX_PIN = { rev: REV, url: `https://github.com/NixOS/nixpkgs/archive/${REV}.tar.gz`, sha256: '10061b7cxl2zv6b41gpk37f8dx8kg3hzswd1fk0g6ij38qcy2x8m' };

type Table = Array<[attr: string, version: string]>;
const NODE: Table = [['nodejs_20', '20.20.2'], ['nodejs_22', '22.23.4'], ['nodejs_24', '24.22.1'], ['nodejs_26', '26.13.0']];
const PHP: Table = [['php82', '8.2.35'], ['php83', '8.3.36'], ['php84', '8.4.27'], ['php85', '8.5.12']];
const PYTHON: Table = [['python311', '3.11.17'], ['python312', '3.12.15'], ['python313', '3.13.17'], ['python314', '3.14.8']];
const SINGLE: Record<string, [attr: string, version: string]> = { valkey: ['valkey', '9.1.2'], redis: ['redis', '8.8.4'], git: ['git', '2.54.0'] };
const TABLES: Record<string, { table: Table; fallback: string }> = {
  node: { table: NODE, fallback: 'nodejs_24' },
  php: { table: PHP, fallback: 'php84' },
  python: { table: PYTHON, fallback: 'python313' },
};

function pick(table: Table, range: string | undefined, fallback: string): string | null {
  if (!range) return fallback;
  const fits = table.filter(([, version]) => satisfies(version, range));
  return fits.at(-1)?.[0] ?? null;
}

/** Whether the pinned tables cover `name` without a lookup (so it can be promised before Nix exists). */
export function knownWithoutLookup(name: string): boolean {
  return name in TABLES || name in SINGLE || name === 'composer';
}

export interface NixMapping {
  /** One `pkgs.…` expression per need name that maps. */
  attrs: Record<string, string>;
  /** Needs no pinned version fits. */
  unsupported: string[];
  /** Needs whose package must be looked up in the pinned set first (no table for them). */
  lookups: Record<string, string>;
  /** The environment of all mapped needs. */
  expression: string;
}

/** The pinned nixpkgs as a Nix expression. */
export const PINNED_PKGS = `import (builtins.fetchTarball { url = "${NIX_PIN.url}"; sha256 = "${NIX_PIN.sha256}"; }) { config = { }; overlays = [ ]; }`; // i18n-ignore: a Nix expression

export function nixExpression(needs: ToolRequirement[]): NixMapping {
  const attrs: Record<string, string> = {};
  const unsupported: string[] = [];
  const lookups: Record<string, string> = {};
  const phpNeed = needs.find((need) => need.name === 'php');
  const phpAttr = phpNeed ? pick(PHP, phpNeed.version, 'php84') : 'php84';
  for (const need of needs) {
    const tabled = TABLES[need.name];
    if (tabled) {
      const attr = pick(tabled.table, need.version, tabled.fallback);
      if (!attr) {
        unsupported.push(need.name);
        continue;
      }
      if (need.name === 'php' && need.extensions?.length) {
        const wanted = need.extensions.map((extension) => `all."${extension}"`).join(' ');
        attrs.php = `(pkgs."${attr}".withExtensions ({ enabled, all }: enabled ++ builtins.filter (e: !(builtins.elem e enabled)) [ ${wanted} ]))`; // i18n-ignore: model input or a Nix expression
      } else attrs[need.name] = `pkgs."${attr}"`;
    } else if (need.name === 'composer') {
      if (!phpAttr) unsupported.push('composer');
      else attrs.composer = `pkgs."${phpAttr}Packages".composer`;
    } else if (SINGLE[need.name]) {
      const [attr, version] = SINGLE[need.name]!;
      if (need.version && !satisfies(version, need.version)) unsupported.push(need.name);
      else attrs[need.name] = `pkgs."${attr}"`;
    } else {
      const attr = need.hints?.nix ?? need.name;
      attrs[need.name] = `pkgs."${attr}"`;
      lookups[need.name] = attr;
    }
  }
  const paths = Object.values(attrs).join(' ');
  return { attrs, unsupported, lookups, expression: `let pkgs = ${PINNED_PKGS}; in pkgs.buildEnv { name = "orqestria-env"; paths = [ ${paths} ]; }` }; // i18n-ignore: model input or a Nix expression
}

/** Looks up packages without a table: `{ name: version }`, `true` when it has no version, `false` when missing. */
export function lookupExpression(lookups: Record<string, string>): string {
  const fields = Object.entries(lookups).map(([name, attr]) => `"${name}" = if pkgs ? "${attr}" then (builtins.tryEval (pkgs."${attr}".version or true)).value else false;`).join(' '); // i18n-ignore: model input or a Nix expression
  return `let pkgs = ${PINNED_PKGS}; in { ${fields} }`; // i18n-ignore: model input or a Nix expression
}
