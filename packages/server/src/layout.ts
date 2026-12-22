/**
 * Where the runtime finds its own files (Mac app design, "Code protection"). From a source checkout
 * they sit around packages/server/src; a release bundles the runtime into one folder
 * (scripts/bundle.ts) and puts them beside the bundle. The bundler defines `__ORQESTRIA_BUNDLED__`.
 */
import { join, resolve, sep } from 'node:path';

declare const __ORQESTRIA_BUNDLED__: boolean | undefined;

export interface RuntimeLayout {
  bundled: boolean;
  /** The checkout, or the release folder that holds `runtime/`. */
  root: string;
  /** The built web UI. */
  uiDir: string;
  /** The built phone app (packages/remote-ui `build:phone`), served by the phone gateway. */
  phoneUiDir: string;
  /** The skills and project templates that ship with Orqestria, with a trailing separator. */
  builtinSkillDir: string;
  /** The script of the macOS notifier app (macNotifier.ts). */
  notifierScript: string;
  /** Orqestria's logo, for the notifier app when the UI is not built. */
  brandIcon: string;
  /** What agy starts for the image tool (images/agy.ts). */
  agyBridge: string;
  /** The scoped SSH broker's stdio bridge for Antigravity. */
  sshAgyBridge: string;
}

/** The files around packages/server/src in a checkout. */
export function sourceLayout(serverSrcDir: string): RuntimeLayout {
  return {
    bundled: false,
    root: resolve(serverSrcDir, '../../..'),
    uiDir: resolve(serverSrcDir, '../../ui/dist'),
    phoneUiDir: resolve(serverSrcDir, '../../remote-ui/dist-phone'),
    builtinSkillDir: resolve(serverSrcDir, '../skills') + sep,
    notifierScript: resolve(serverSrcDir, 'notifier', 'notifier.js'),
    brandIcon: resolve(serverSrcDir, '../../ui/assets/brand/icon-512.png'),
    agyBridge: resolve(serverSrcDir, 'images', 'agyBridge.ts'),
    sshAgyBridge: resolve(serverSrcDir, 'publish', 'ssh', 'agyBridge.ts'),
  };
}

/** The files beside a bundled runtime (`<release>/runtime/`). */
export function bundleLayout(runtimeDir: string): RuntimeLayout {
  return {
    bundled: true,
    root: resolve(runtimeDir, '..'),
    uiDir: join(runtimeDir, 'ui'),
    phoneUiDir: join(runtimeDir, 'phone'),
    builtinSkillDir: join(runtimeDir, 'skills') + sep,
    notifierScript: join(runtimeDir, 'notifier', 'notifier.js'),
    brandIcon: join(runtimeDir, 'brand', 'icon-512.png'),
    agyBridge: join(runtimeDir, 'agy-bridge.mjs'),
    sshAgyBridge: join(runtimeDir, 'ssh-agy-bridge.mjs'),
  };
}

export const layout: RuntimeLayout = typeof __ORQESTRIA_BUNDLED__ !== 'undefined' && __ORQESTRIA_BUNDLED__
  ? bundleLayout(import.meta.dirname)
  : sourceLayout(import.meta.dirname);

/** Agent children cannot replace code a later trusted runtime or bridge will load. */
export function runtimeCodePaths(): string[] {
  return layout.bundled ? [join(layout.root, 'runtime')] : [
    join(layout.root, 'packages', 'server', 'src'), join(layout.root, 'packages', 'server', 'package.json'),
    join(layout.root, 'packages', 'server', 'node_modules'), join(layout.root, 'packages', 'node_modules'),
    join(layout.root, 'packages', 'providers'), join(layout.root, 'packages', 'i18n'), join(layout.root, 'node_modules'),
  ];
}
