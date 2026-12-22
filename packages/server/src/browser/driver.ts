/**
 * What the browser service needs from a browser. The Chrome implementation sits behind it, so the
 * service and its tools are tested without Chrome.
 */
import type { OverlayCommand, OverlayInit } from './overlay.ts';
import type { SavedBrowserDownload } from './download.ts';
import type { BrowserDiagnostics } from './diagnostics.ts';

/** An action whose connection broke while it ran may or may not have happened; it is never replayed. */
export type BrowserOutcome = 'done' | 'uncertain';

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserTab {
  /** Present when this driver can collect tab-scoped diagnostic evidence. */
  readonly diagnostics?: BrowserDiagnostics;
  /** Stable and random, e.g. `t_1a2b3c4d`. */
  readonly id: string;
  url(): string;
  goto(url: string): Promise<void>;
  back(): Promise<void>;
  /** The page as accessibility-tree text with element refs (`[ref=e2]`). */
  snapshot(): Promise<string>;
  /**
   * A PNG; the caller hides the overlay first. `width`: the page laid out at that width (a phone below 768) for this
   * picture only; `full`: the whole page, not only what fits.
   */
  screenshot(options?: { width?: number; full?: boolean }): Promise<Buffer>;
  /** Lays the page out at `width` (a phone below 768) until called with null: the size it took, or null once reset. */
  resize(width: number | null, height?: number): Promise<{ width: number; height: number } | null>;
  box(ref: string): Promise<Box | null>;
  /** Whether the element is a password input: the only place a stored password goes. */
  isPassword(ref: string): Promise<boolean>;
  click(ref: string): Promise<BrowserOutcome>;
  /** Download one selected media item into a trusted, exclusive runtime directory. */
  download?(ref: string, directory: string, signal?: AbortSignal): Promise<SavedBrowserDownload>;
  type(ref: string, text: string, submit: boolean): Promise<BrowserOutcome>;
  press(key: string): Promise<BrowserOutcome>;
  select(ref: string, value: string): Promise<BrowserOutcome>;
  scroll(target: { ref: string } | { direction: 'up' | 'down' }): Promise<void>;
  /** Runs in the overlay's isolated world; a page without the overlay yet is skipped. */
  overlay(command: OverlayCommand): Promise<void>;
  front(): Promise<void>;
  close(): Promise<void>;
  onClosed(listener: () => void): void;
}

export interface BrowserDriver {
  /** Whether a Chrome to launch was found. */
  available(): boolean;
  /**
   * Opens a tab, launching the browser on first use (and again after the person closed it). With
   * `init` the tab shows that agent's overlay; without, it is the person's own tab.
   */
  open(url: string, init: OverlayInit | null): Promise<BrowserTab>;
  profileDir(): string;
  close(): Promise<void>;
}
