/** System errors that say this computer could not do the work: disk, open files, memory, or a volume that fails. */
const HOST_FAULTS: ReadonlySet<string> = new Set(['ENOSPC', 'EDQUOT', 'EMFILE', 'ENFILE', 'ENOMEM', 'EIO', 'EROFS']);

/**
 * The errno code of such a fault, else null. Code that turns any failure into an answer of its own ("sign in
 * again", "no isolation") asks this first: those answers send the person after the wrong thing.
 */
export function hostFaultCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && HOST_FAULTS.has(code) ? code : null;
}
