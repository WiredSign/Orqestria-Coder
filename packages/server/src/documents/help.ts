/** Progressive, agent-facing guidance. Examples are optional editable starting points. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DOCUMENT_ASSETS, COMPILER_VERSION } from './engine.ts';

const common = {
  engine: COMPILER_VERSION,
  fonts: ['Source Sans 3', 'Libertinus Serif', 'DejaVu Sans Mono', 'New Computer Modern Math'],
  packages: ['@preview/cetz:0.3.4', '@preview/lilaq:0.3.0', '@preview/fletcher:0.5.7'],
  limits: { pages: 60, sources: 80, sourceBytes: 2_000_000, assetBytes: 20 * 1024 * 1024, attachmentBytes: 25 * 1024 * 1024, inspectPagesPerCall: 4 },
};
export function documentHelp(topic = 'overview') {
  const examples = (names: string[]) => Object.fromEntries(names.map(name => [`${name}.typ`, readFileSync(join(DOCUMENT_ASSETS, 'examples', `${name}.typ`), 'utf8')]));
  if (topic === 'posters') return { ...common, skill: { name: 'document-poster-art', content: readFileSync(join(DOCUMENT_ASSETS, 'skills/document-poster-art/SKILL.md'), 'utf8') }, references: { editorial: { action: 'help', topic: 'editorial' }, prepress: { action: 'help', topic: 'prepress' } }, examples: examples(['poster-report']), exampleAssets: ['images/hero.png'] };
  if (topic === 'editorial' || topic === 'prepress') {
    const name = topic === 'editorial' ? 'design-principles.md' : 'production-and-critique.md';
    return { ...common, reference: { name, content: readFileSync(join(DOCUMENT_ASSETS, 'skills/document-poster-art/references', name), 'utf8') } };
  }
  if (topic === 'layout') return { ...common, guidance: 'Create your own composition. Use grid/columns for alignment; pagebreak only for intentional sections. Keep breathing space, readable body text, consistent spacing and contrasting labels. Use supplied images through asset IDs; inspect the actual PDF after every revision.', examples: examples(['brochure', 'research']) };
  if (topic === 'charts') return { ...common, guidance: 'Lilaq provides labelled axes and data plots; CeTZ draws vector infographics; Fletcher draws flow diagrams. Use only provided or cited real data; sample values below are explicitly fictional. Preserve units, axis baselines, legends and sources. Never generate chart numbers or labels as a bitmap.', examples: examples(['report', 'charts']) };
  if (topic === 'brand') return { ...common, guidance: 'Include brand.json in sources; read it with json("brand.json"). Use brand colors with rgb(brand.primary), text(font: brand.bodyFont), and a supplied logo asset. Keep the original logo/photo; generate only illustrative material. Content, language, tone and layout follow the person\'s prompt.', sources: { 'brand.json': JSON.stringify({ primary: '#163047', accent: '#00A89B', bodyFont: 'Source Sans 3', headingFont: 'Libertinus Serif', language: 'hu' }, null, 2) } };
  if (topic === 'assets') return { ...common, guidance: 'asset accepts exactly one of svg, attachmentId, path (inside the project), or generate {prompt,shape,transparent,references}. It returns assetId. Pass render.assets as {"images/hero.png":"assetId"}; then use #image("images/hero.png",width:100%). Supported raster formats: PNG/JPEG/WebP/GIF. SVG must be self-contained, with no scripts or external links. GPT image generation uses the existing Images integration via Codex image_gen and ChatGPT sign-in; it requires Images to be enabled and available. It does not need a Beatra account or a separate API key. Load help(topic:"posters") before composing a cover or editorial illustration. Keep text and factual charts native to Typst.' };
  return { ...common, workflow: [
    'Choose audience, story, sections, page rhythm and visual direction from the prompt. Reuse brand/source data; ask only for genuinely missing information.',
    'Request help(topic:layout|charts|brand|assets|posters). The posters topic loads the editorial art skill and links to design principles (editorial) and critique/print checks (prepress). Plan each page\'s purpose before generating art: ordinary report pages use native text, charts and tables; other poster treatments need a page-specific reason. Optional examples are editable freeform Typst, not fixed templates.',
    'Create or import assets. Render {title,entry:"main.typ",sources:{...},assets:{path:assetId},requirements:{requiredText:[...],source:"user requirements"}}. RequiredText proves text presence only.',
    'Inspect {documentId,revision,pages:[1,2,3,4]}; repeat for ALL pages. Check typography, photos, chart scales, labels, numerical accuracy, tables and clipping. source:true returns editable sources.',
    'Fix by rendering the complete new source map with documentId and expectedRevision. Failed compilation leaves the previous successful revision intact.',
    'Deliver {documentId,revision,review:{pages:[all page numbers],content:"what you checked against sources",visual:"what you observed on rendered pages"}}. This is recorded as author review, not independent approval. Explicit stage:draft may retain an incomplete result with its missing checks.',
    'Attach an existing PDF with exactly one source: attachmentId (from delivery, the current task/conversation, this run, or project knowledge), or path inside the current project. Targets: {type:"chat"} for this Hub reply only; {type:"work_item",workItemId} for a live same-project task; {type:"knowledge",title,summary} for a searchable knowledge note. Example: {action:"attach",attachmentId:"<PDF ID>",target:{type:"knowledge",title:"Quarterly report",summary:"Factual findings and source context"}}. Reuse the returned attachment.id: links are idempotent and knowledge retries preserve existing notes and human edits. Help lists up to 50 available PDFs; pdfsTruncated indicates more exist. Do not claim imported PDFs were checked by Studio.',
  ], examples: examples(['report']) };
}
