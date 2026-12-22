import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A fake CLI for real-process tests: `<name>.js` plus the launcher this platform would have. On
 * Windows that is the shim npm's cmd-shim writes for an installed CLI, so the fake goes through the
 * same unwrapping as an npm-installed `codex`; elsewhere a sh wrapper. Returns the folder to put on
 * PATH.
 */
export function writeFakeCli(dir: string, name: string, source: string): string {
  writeFileSync(join(dir, `${name}.js`), source);
  if (process.platform === 'win32') {
    writeFileSync(join(dir, `${name}.cmd`), npmCmdShim(`${name}.js`));
  } else {
    const launcher = join(dir, name);
    writeFileSync(launcher, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(join(dir, `${name}.js`))} "$@"\n`);
    chmodSync(launcher, 0o755);
  }
  return dir;
}

/** cmd-shim 7's text for a `#!/usr/bin/env node` script at `target`, relative to the shim's folder. */
function npmCmdShim(target: string): string {
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`,
    '',
  ].join('\r\n');
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
