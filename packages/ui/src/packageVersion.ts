/** Display only: keep prerelease labels, but leave exact build identity to links and details. */
export function formatPackageVersion(version: string): string {
  return version.replace(/^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\+[0-9A-Za-z.-]+$/, '$1');
}
