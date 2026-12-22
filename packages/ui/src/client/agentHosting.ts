/** Public owner-facing snapshots. Credentials and run capabilities never travel in these views. */
import type { DoSelection, Environment, ProviderKind } from '../../app/publish/types';

export interface AgentToolInventory {
  projectId: string;
  agent: { id: string; name: string; provider: string };
  integrations: Array<{ name: string; tools: string[] | null; mode: 'all' | 'read_only' | 'choose'; available: boolean }>;
  hosting: {
    providers: Array<{ provider: ProviderKind; supported: boolean }>;
    tools: string[];
    targets: Array<{
      id: string; provider: ProviderKind; environment: Environment; component: string; state: string;
      ready: boolean; setupUrl: string; operations: Array<{ operation: string; permission: 'allow' | 'ask' | 'deny' }>;
    }>;
  };
}

type SetupCommon = { environment: Environment; component: string };
export type PublishSetupInput = SetupCommon & (
  | { provider: 'vercel'; settings?: { projectName: string } }
  | { provider: 'ssh_docker'; settings?: { host: string; port: number; username: string } }
  | { provider: 'sftp'; settings?: { protocol: 'sftp' | 'ftps' | 'ftp'; host: string; port: number; username: string; auth: 'password' | 'key' } }
  | { provider: 'do_app'; settings?: DoSelection }
);
export interface PublishSetupRequest {
  id: string; projectId: string; agentId: string; owner: { type: 'conversation' | 'work_item'; id: string };
  input: PublishSetupInput; requestHash: string;
  status: 'pending' | 'applying' | 'applied' | 'rejected' | 'expired' | 'stale' | 'needs_attention';
  createdAt: string; expiresAt: string; reviewUrl: string; continueUrl: string | null; targetId: string | null;
}
export interface McpSetupRequest {
  id: string; projectId: string; agentId: string; owner: { type: 'conversation' | 'work_item'; id: string };
  provider: 'codex' | 'claude-code' | 'antigravity'; spec: { name: string; url: string };
  createdAt: string; expiresAt: string; status: 'pending' | 'expired'; reviewUrl: string;
}
