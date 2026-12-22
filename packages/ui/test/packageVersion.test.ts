import { describe, expect, it } from 'vitest';
import { formatPackageVersion } from '../src/packageVersion';

describe('package version display', () => {
  it.each([
    ['1.0.0+37450ced3b6ac5e0471f54b7', '1.0.0'],
    ['1.2.3-rc.1+build.77', '1.2.3-rc.1'],
    ['2.10.4', '2.10.4'],
    ['1.2.3-beta.2', '1.2.3-beta.2'],
    ['1.2', '1.2'],
    ['custom+draft', 'custom+draft'],
    ['', ''],
  ])('renders %s as %s without reinterpreting custom labels', (version, expected) => {
    expect(formatPackageVersion(version)).toBe(expected);
  });
});
