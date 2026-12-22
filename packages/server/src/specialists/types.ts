import type { ProviderId } from '@orqestria/providers';
import type { Agent } from '../agents.ts';

/** Source definitions for installed specialists and portable catalog packages. Persona text is model input. */
export interface SpecialistDefinition {
  id: string;
  name: string;
  portrait: string;
  group: 'crm' | 'discovery' | 'opensource' | 'frontend' | 'ai' | 'recovery' | 'game' | 'education' | 'recruitment';
  provider: ProviderId;
  preferredModel: string;
  role: string;
  description: string;
  persona: Agent['persona'];
  skills: Array<{ name: string; mode: 'mandatory' | 'dynamic'; when: string }>;
  sources: string[];
}
