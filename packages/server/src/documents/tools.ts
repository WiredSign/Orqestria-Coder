/** Agent-facing schemas and instructions. No UI copy lives here. */
import { z } from 'zod';

export const DOCUMENTS_NAME = 'orqestria_documents';
export const DOCUMENTS_TOKEN_ENV = 'ORQESTRIA_DOCUMENTS_TOKEN';
export const DOCUMENTS_MCP_PATH = '/api/mcp/documents';
export const DOCUMENT_TOOL = 'document_studio';
const id = z.string().uuid();
const page = z.number().int().min(1).max(60);
const reference = { documentId: id, revision: z.number().int().min(1) };
export const documentSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('help'), topic: z.enum(['overview', 'layout', 'charts', 'brand', 'assets', 'posters', 'editorial', 'prepress']).optional() }).strict(),
  z.object({ action: z.literal('asset'), name: z.string().min(1).max(120), svg: z.string().max(500_000).optional(), attachmentId: id.optional(), path: z.string().max(500).optional(), generate: z.object({ prompt: z.string().min(1).max(4000), shape: z.enum(['square', 'landscape', 'portrait']).optional(), transparent: z.boolean().optional(), references: z.array(z.string()).max(8).optional() }).strict().optional() }).strict(),
  z.object({ action: z.literal('render'), documentId: id.optional(), expectedRevision: z.number().int().min(1).optional(), title: z.string().trim().min(1).max(140), entry: z.string().max(180).default('main.typ'), sources: z.record(z.string(), z.string()), assets: z.record(z.string(), id).optional(), requirements: z.object({ requiredText: z.array(z.string().min(1).max(300)).max(80), source: z.string().min(1).max(1000) }).strict().optional() }).strict(),
  z.object({ action: z.literal('inspect'), ...reference, pages: z.array(page).min(1).max(4).optional(), source: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('deliver'), ...reference, stage: z.enum(['draft', 'final']).default('final'), review: z.object({ pages: z.array(page).min(1).max(60), content: z.string().trim().min(1).max(4000), visual: z.string().trim().min(1).max(4000) }).strict().optional() }).strict(),
  z.object({ action: z.literal('attach'), attachmentId: id.optional(), path: z.string().min(1).max(500).optional(), target: z.discriminatedUnion('type', [
    z.object({ type: z.literal('chat') }).strict(),
    z.object({ type: z.literal('work_item'), workItemId: id }).strict(),
    z.object({ type: z.literal('knowledge'), title: z.string().trim().min(1).max(140).optional(), summary: z.string().trim().min(1).max(6000) }).strict(),
  ]) }).strict(),
]);
export type DocumentRequest = z.infer<typeof documentSchema>;
export type RenderRequest = Extract<DocumentRequest, { action: 'render' }>;

export const DOCUMENT_PROMPT = 'Use document_studio when the person requests a PDF, report, brochure, catalog or infographic document. Start with help for bundled fonts, chart libraries and working examples. Plan the visual hierarchy, compose freeform Typst sources, render, inspect every actual PDF page, correct issues and deliver the exact reviewed revision. Use sourced data for charts. For editorial cover, poster or illustration work, load help(topic:"posters") for the bundled document-poster-art skill. Its references provide concept development (topic:"editorial") and evidence-backed critique or print handoff (topic:"prepress"). Use poster treatment selectively: an optional cover, a purposeful illustration page, or a page-specific justified exception; never make every report page a generated poster by default. Keep headings, body text, chart labels, data and tables native to Typst. Request GPT image generation with asset.generate through the existing Images integration (Codex image_gen with ChatGPT sign-in), then place the returned assetId in render.assets. Generation is optional and depends on that integration; preserve supplied logos/photos. PDF and editable sources appear as attachments after delivery. Use explicit draft for concept-only or incomplete material and state its limits. Final delivery records author review, not press readiness or PDF/X certification; digital-only work does not require print specifications. Use attach with exactly one of attachmentId or a project-local PDF path to show a PDF in the current Hub reply (target:{type:"chat"}), attach it to a same-project task (target:{type:"work_item",workItemId}), or publish it with a factual searchable summary in the project knowledge base (target:{type:"knowledge",title,summary}). Reuse the returned attachment.id for other destinations and retries; help lists available PDF attachment IDs. Attaching an existing PDF does not certify its content or design.';

export function documentTools(readOnly: boolean) {
  const schemas = readOnly ? documentSchema.options.filter(s => ['help', 'inspect'].includes(s.shape.action.value)) : documentSchema.options;
  return [{ name: DOCUMENT_TOOL, description: 'Create, inspect, deliver and attach PDFs to tasks, project knowledge or the current Hub reply. Freeform Typst, GPT image assets through the Images integration, vector charts and local fonts. Request help for examples and available PDFs; topic:"posters" loads selective art craft, "editorial" design principles, "prepress" critique and print checks. Reviewers may only help/inspect.',
    inputSchema: { type: 'object', oneOf: schemas.map(s => { const { $schema: _, ...schema } = z.toJSONSchema(s); return schema; }) },
    annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: !readOnly, idempotentHint: readOnly },
  }];
}
