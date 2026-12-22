/** Public routes never include session tickets, credentials or arbitrary action URLs. */
export function publishSetupHref(environment: 'live' | 'test', component = 'app'): string {
  return `#/publish/setup/${environment}${component === 'app' ? '' : `/${component}`}`;
}
export function isPublishRoute(href: string | null): boolean {
  return href !== null && /^#\/publish(?:\/(?:setup\/(?:live|test)(?:\/[a-z0-9][a-z0-9-]{0,39})?|(?:plans|runs|requests|mcp-requests)\/[\w-]+))?$/.test(href);
}
