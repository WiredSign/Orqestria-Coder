import type { Bundle } from './bundle.ts';

// Published v1 teams predate leadAgentId. These are their explicitly authored
// directors, not a heuristic based on member order, display names or workflow steps.
const publishedLeads: Record<string, {team: string; agent: string}> = {
  'orqestria-ai-research-engineering-lab': {team:'team-ai-research-lab', agent:'agent-lab-director'},
  'orqestria-competitive-war-room': {team:'team-competitive-war-room', agent:'agent-ci-sentinel'},
  'orqestria-scientific-discovery-team': {team:'team-scientific-discovery', agent:'agent-science-principal'},
  'orqestria-startup-venture-studio': {team:'team-startup-venture-studio', agent:'agent-studio-venture'},
  'orqestria-team-opportunity-intelligence': {team:'team-opportunity-intelligence', agent:'agent-opportunity-horizon'},
};

export function catalogTeamLead(bundle: Bundle): string | undefined {
  if (bundle.package.kind !== 'team') return;
  const team = bundle.entities.teams.find(team => team.id === bundle.package.root);
  if (!team) return;
  const published = publishedLeads[bundle.package.id];
  const lead = team.leadAgentId !== undefined ? team.leadAgentId
    : published?.team === team.id ? published.agent : undefined;
  return lead && team.agentIds.includes(lead) ? lead : undefined;
}
