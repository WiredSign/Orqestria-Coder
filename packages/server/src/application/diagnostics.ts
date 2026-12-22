import { homedir } from 'node:os';
import { redact } from '@orqestria/providers';

/** Diagnostic text keeps its whole stored shape after removing URL credentials and local roots. */
export function safeDiagnostic(text: string, privateRoot: string) {
  const urlsRemoved = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, raw => {
    const url = URL.parse(raw);
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return '<url>';
    return `${url.origin}${url.pathname}`;
  });
  let safe = redact(urlsRemoved);
  for (const root of [privateRoot, homedir()]) {
    if (root.length > 1) safe = safe.replaceAll(root, '<local-home>');
  }
  return safe;
}

export function redactData(value: unknown, privateRoot: string): unknown {
  if (typeof value === 'string') return safeDiagnostic(value, privateRoot);
  if (Array.isArray(value)) return value.map(entry => redactData(entry, privateRoot));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, val]) => [key, redactData(val, privateRoot)]));
  }
  return value;
}
