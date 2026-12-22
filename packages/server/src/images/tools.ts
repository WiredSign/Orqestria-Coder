/**
 * What the image tool's endpoint (mcpServer.ts) and its Antigravity bridge (agyBridge.ts) both say: the
 * server's name, how it answers `initialize`, the two tools as an MCP client lists them, and the variables a
 * run hands the bridge. Plain data and nothing imported at run time, so the bridge, which agy starts for
 * every invocation, loads it at once.
 */
import type { TaskMode } from '@orqestria/providers';

/** The built-in MCP server's name in every CLI that gets it. */
export const IMAGES_NAME = 'orqestria_images';

/**
 * The variables of a run's token and of the tool's address. A Codex run reads its token from the first (the
 * adapter blanks it in the model's shell); the bridge an Antigravity run starts reads both.
 */
export const IMAGES_TOKEN_ENV = 'ORQESTRIA_IMAGES_TOKEN';
export const IMAGES_URL_ENV = 'ORQESTRIA_IMAGES_URL';

/**
 * Takes a run's variables out of Orqestria's own environment, at the start of the server and of every
 * command: an Orqestria started from an agy run's shell must not hand that run's token to the CLIs it runs.
 */
export function forgetRunVariables(env: NodeJS.ProcessEnv = process.env): void {
  delete env[IMAGES_TOKEN_ENV];
  delete env[IMAGES_URL_ENV];
  delete env.ORQESTRIA_SSH_RUN_TOKEN;
  delete env.ORQESTRIA_SSH_URL;
  delete env.ORQESTRIA_BROWSER_TOKEN;
  delete env.ORQESTRIA_DOCUMENTS_TOKEN;
  delete env.ORQESTRIA_MEDIA_TOKEN;
}

/** The protocol versions the server speaks; a client asking for another gets the fallback and decides whether it can. */
const PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const FALLBACK_PROTOCOL = '2025-06-18';

/** The `initialize` result for a client that asked for `asked`. */
export function initializeResult(asked: unknown): { protocolVersion: string; capabilities: { tools: object }; serverInfo: { name: string; version: string } } {
  const protocolVersion = typeof asked === 'string' && PROTOCOL_VERSIONS.includes(asked) ? asked : FALLBACK_PROTOCOL;
  return { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: IMAGES_NAME, version: '0.1.0' } };
}

export type ImageShape = 'landscape' | 'portrait' | 'square';

export const SHAPE_SIZES: Record<ImageShape, string> = {
  landscape: '1536x1024',
  portrait: '1024x1536',
  square: '1024x1024',
};

/** A tool as `tools/list` gives it. Its description and schema are model input: English, not translated. */
export interface ImageTool {
  name: string;
  description: string;
  inputSchema: object;
  annotations: object;
}

export const GENERATE_IMAGE: ImageTool = {
  name: 'generate_image',
  description: 'Makes 1 to 4 images from a description and attaches them to the task or reply this run belongs to; it can take a few minutes. Returns each image\'s attachmentId, name and a path you can read it from.', // i18n-ignore: model input
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', minLength: 1, maxLength: 4000, description: 'What the image shows: subject, style, colors, mood. 1 to 4000 characters.' }, // i18n-ignore: model input
      shape: { type: 'string', enum: Object.keys(SHAPE_SIZES), description: `The shape: ${Object.entries(SHAPE_SIZES).map(([shape, size]) => `${shape} ${size}`).join(', ')}. Default landscape.` }, // i18n-ignore: model input
      transparent: { type: 'boolean', description: 'A transparent background instead of a filled one. Default false.' }, // i18n-ignore: model input
      count: { type: 'integer', minimum: 1, maximum: 4, description: 'How many images to make, 1 to 4. Default 1.' }, // i18n-ignore: model input
      references: { type: 'array', items: { type: 'string' }, maxItems: 8, description: 'Up to 8 images to look at first, to keep a subject or style: attachment ids of this work, paths of image files inside your working folder, or the path of an image listed in your prompt.' }, // i18n-ignore: model input
    },
    required: ['prompt'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
};

export const SAVE_IMAGE: ImageTool = {
  name: 'save_image',
  description: 'Copies an image of this work into your working folder at a relative path such as public/hero.png, and returns the path written; a path without an extension gets the image\'s.', // i18n-ignore: model input
  inputSchema: {
    type: 'object',
    properties: {
      attachmentId: { type: 'string', description: 'The image\'s attachmentId, or the path generate_image returned or your prompt lists for it.' }, // i18n-ignore: model input
      path: { type: 'string', description: 'Where to put it, relative to your working folder.' }, // i18n-ignore: model input
    },
    required: ['attachmentId', 'path'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false },
};

/** The tools a run with this mode is told of: `save_image` only when it may write into the project. */
export function imageToolsFor(mode: TaskMode): ImageTool[] {
  return mode === 'workspace_write' ? [GENERATE_IMAGE, SAVE_IMAGE] : [GENERATE_IMAGE];
}

/** Their names, as an Antigravity run's prompt and grants name them; a run that may write has all of them. */
export function imageToolNames(mode: TaskMode): string[] {
  return imageToolsFor(mode).map((tool) => tool.name);
}
