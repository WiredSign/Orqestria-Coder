/** MCP schemas and instructions are model input, never UI copy. */
import { z } from 'zod';
export const MEDIA_NAME = 'orqestria_media';
export const MEDIA_TOKEN_ENV = 'ORQESTRIA_MEDIA_TOKEN';
export const MEDIA_MCP_PATH = '/api/mcp/media';
export const mediaProviderSchema = z.enum(['gemini', 'flow', 'flow-music']);
export const mediaSchemas = {
  media_connections: z.object({}).strict(),
  media_request_connection: z.object({ provider: mediaProviderSchema }).strict(),
  speech_generate: z.object({ text: z.string().trim().min(1).max(20000), voice: z.string().regex(/^[A-Za-z0-9_/-]{1,120}$/).optional(), style: z.string().max(1000).optional(), languageCode: z.string().regex(/^[a-zA-Z-]{2,20}$/).optional() }).strict(),
};
export type SpeechArguments = z.infer<typeof mediaSchemas.speech_generate>;
export const MEDIA_PROMPT = 'Use orqestria_media for Gemini narration and Google Flow video or Flow Music access. Check media_connections first. When a provider is disconnected, call media_request_connection with gemini, flow, or flow-music to display a secure connection card in the current chat. Never ask for API keys in chat, tools, shell commands or project files. Wait for the person to connect, then check status again. speech_generate creates narration from supplied text; use its returned local audio path. For Flow, use flow_open with provider video or music, inspect flow_snapshot and act only on current element references. Use flow_handover for Google sign-in; never enter or retrieve passwords. Generation or download requires the built-in user approval; never bypass it through another browser or shell. Use flow_download to import the actual result into the project and report only its returned local path. Do not claim a connection or generation succeeded without a successful result.';
export function mediaTools(readOnly: boolean) {
  return Object.entries(mediaSchemas).filter(([name]) => !readOnly || name === 'media_connections').map(([name, schema]) => {
    const { $schema: _, ...inputSchema } = z.toJSONSchema(schema);
    return { name, description: name === 'media_connections' ? 'Read media connection status without credentials.' : name === 'media_request_connection' ? 'Show a secure provider connection card to the person; never accepts API keys.' : 'Generate narration using the person’s connected Gemini account; returns local audio metadata.', inputSchema, annotations: { readOnlyHint: name === 'media_connections', destructiveHint: false, openWorldHint: name === 'speech_generate', idempotentHint: name === 'media_connections' } };
  });
}
