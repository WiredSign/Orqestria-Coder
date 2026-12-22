#!/usr/bin/env node
import { runStdioBridge } from './bridge.ts';
import {
  DEFAULT_PACKAGE_SPEC,
  initSitesMcp,
  loadSavedSitesAuth,
  resolveInitToken,
  type SupportedMcpClient,
} from './init.ts';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0] ?? 'help';

  if (sub === 'init') {
    let argvToken = '';
    let forceStdin = false;
    let mcpUrl: string | undefined;
    let clientFilter: SupportedMcpClient[] | undefined;

    for (let i = 1; i < args.length; i++) {
      const a = args[i] ?? '';
      const next = args[i + 1];
      if (a === '--token' && next) {
        argvToken = next;
        i += 1;
      } else if (a.startsWith('--token=')) {
        argvToken = a.slice('--token='.length);
      } else if (a === '--token-stdin') {
        forceStdin = true;
      } else if (a === '--url' && next) {
        mcpUrl = next;
        i += 1;
      } else if (a.startsWith('--url=')) {
        mcpUrl = a.slice('--url='.length);
      } else if (a === '--client' && next) {
        const c = next as SupportedMcpClient;
        i += 1;
        if (c === 'claude' || c === 'codex' || c === 'antigravity') {
          clientFilter = [c];
        }
      }
    }

    const token = await resolveInitToken({ argvToken, forceStdin });
    if (!token) {
      process.stderr.write(
        [
          `Usage: npx -y '${DEFAULT_PACKAGE_SPEC}' init [--token orq_sites_...]`,
          `   or: pbpaste | npx -y '${DEFAULT_PACKAGE_SPEC}' init`,
          `   or: npx -y '${DEFAULT_PACKAGE_SPEC}' init   (prompts interactively with hidden input)`,
        ].join('\n') + '\n',
      );
      process.exit(1);
    }

    const res = initSitesMcp({ token, mcpUrl, clients: clientFilter });
    const bridgeLine = res.bridgeScriptPath
      ? `\nPinned local bridge installed (0700) to ${res.bridgeScriptPath}`
      : '';
    process.stdout.write(
      `Orqestria Sites MCP configured (${res.configuredClients.join(', ')}).\nCredentials saved with 0600 permissions to ${res.authFilePath}${bridgeLine}\n`,
    );
    return;
  }

  if (sub === 'serve') {
    const auth = loadSavedSitesAuth();
    await runStdioBridge({ token: auth.token, mcpUrl: auth.mcpUrl });
    return;
  }

  process.stdout.write(
    [
      'Orqestria Sites MCP CLI',
      `  npx -y '${DEFAULT_PACKAGE_SPEC}' init          # interactive hidden token prompt`,
      `  pbpaste | npx -y '${DEFAULT_PACKAGE_SPEC}' init`,
      `  npx -y '${DEFAULT_PACKAGE_SPEC}' init --token orq_sites_...`,
      `  node ~/.orqestria/bin/orqestria-sites-mcp.mjs serve`,
    ].join('\n') + '\n',
  );
}

void main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
