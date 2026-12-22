/** Host policy at check dispatch or while preparing the next step. It describes an available
 * route, never proof that Chromium ran, failed, or that a test passed. */
export interface ProjectBrowserTestRoute {
  kind: 'browser_test_route';
  projectDesktopAppsAllowed: boolean;
  /** This route does not authorize substituting a smoke check for the required suite. */
  requiredSuiteSubstituted: false;
}

export function projectBrowserTestRoute(projectDesktopAppsAllowed: boolean): ProjectBrowserTestRoute {
  return { kind: 'browser_test_route', projectDesktopAppsAllowed, requiredSuiteSubstituted: false };
}

/** A policy-derived next-step hint, separate from terminal output and model-authored diagnosis. */
export function browserTestNextStep(route: ProjectBrowserTestRoute): string {
  return [
    `Project setting: desktop apps in the sandbox is ${route.projectDesktopAppsAllowed ? 'on' : 'off'}. This is a project capability, not a browser or test result.`,
    route.projectDesktopAppsAllowed
      ? 'If the required browser suite was blocked by the earlier setting, use the already approved project-local runner and continue the pending verification with the original required suite. Do not start the implementation over.'
      : 'On macOS this setting can prevent a project-launched browser subprocess from opening a tab, even though its browser process started. If the project browser route is blocked, use an already-authorized runner only if it can run the exact required suite. If it cannot, preserve the existing changes and report the missing check and the exact project permission once rather than retrying unchanged.',
    'An assigned Orqestria browser tool can verify specific browser interactions using the project’s own isolated fixture; it does not replace the required test command. Keep the required suite, original criteria, and existing approval boundaries.',
  ].join(' ');
}
