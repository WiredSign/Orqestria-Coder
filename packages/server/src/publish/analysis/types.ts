/**
 * What Publish learned about a commit: the shape of ProjectAnalysis, with how sure each field is and
 * where it came from. Types only; detect.ts fills them, compat.ts and the adapters read them.
 */

export type Certainty = 'sure' | 'guess' | 'unknown';
export interface Field<T> { value: T | null; source: 'detected' | 'agent' | 'user'; certainty: Certainty; evidence: string[] }
export type EnvClass = 'generated' | 'derived' | 'platform' | 'person';
export interface EnvName { name: string; required: boolean; class: EnvClass; format?: 'laravel_app_key' | 'hex32' | 'base64_32' }
/** What a workspace package is, in the words the wizard gives it. The web serves the first three; the rest are not published. */
export type PackageKind = 'website' | 'web_app' | 'server' | 'desktop' | 'mobile' | 'tests' | 'library';
/** The agent's sentence per part of a monorepo (`ProjectAnalysis.partNames`), in the language it was written in. */
export interface PartNames { locale: string; source: 'agent'; byPackage: Record<string, string> }
export interface ProjectAnalysis {
  commitSha: string; runtime: Field<'static' | 'node' | 'php' | 'python' | 'other'>; runtimeVersion: Field<string>;
  framework: Field<string>; packageManager: Field<'npm' | 'pnpm' | 'yarn' | 'bun' | 'composer'>; root: Field<string>;
  packages: string[];
  /** Every package `packages` lists, and what it is. Missing from an analysis stored before packages were told apart. */
  packageKinds?: Record<string, PackageKind>;
  /**
   * The name a website or web app among `packages` gives itself (the `<title>` of its start page, else the
   * `productName` or `displayName` of its package.json; for a Next.js app, its metadata's static title), by
   * package. Project content, never translated. Empty when no part names itself; missing for a project that
   * is not a workspace, and from an analysis stored before parts were named.
   */
  partTitles?: Record<string, string>;
  /**
   * One plain sentence per part the web can serve, for a person who is not a developer, written by the
   * agent pass in the language the analysis was started in (`locale`). Only a guess (`source: 'agent'`),
   * and shown only to a page in that language. Missing when the pass did not run or gave nothing usable.
   */
  partNames?: PartNames;
  build: Field<string[]>; start: Field<string[]>; port: Field<number>; outputDir: Field<string>;
  needsServerProcess: Field<boolean>; workers: Field<string[]>; cron: Field<string[]>; persistentFiles: Field<string[]>;
  database: Field<{ kind: 'postgres' | 'mysql' | 'sqlite' | 'other'; envNames: string[] }>; websockets: Field<boolean>;
  envNames: EnvName[]; healthPath: Field<string>; existingConfig: string[];
}
