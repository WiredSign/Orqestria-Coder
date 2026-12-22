# Public feature walkthrough

This standalone entry imports the production `GitPage`, app shell markup, project switcher,
global search and styles. `?feature=board` renders the production `BoardController` with
sample task events. `?feature=roadmap` uses the production Roadmap renderer and its
actual detail controls; sample verification covers one criterion and explicitly leaves
parts without criteria unassessed. Portraits are imported from the real agent assets, so Vite fingerprints
and ships them with the demo. The knowledge walkthrough uses the document reader and revision comparison. Additional demos
use `AgentHub`, `renderSkillsPage`, `renderSecurityPage`, `PublishPage` and `ProjectStatusPage`.
Team settings, MCP assignments, error tickets and catalog previews also use their production renderers.
All eighteen walkthroughs support four resettable scenes. The dependency package and advisory IDs
are explicitly fictional. Publishing and monitoring display snapshots, never real operations.
Only the data client is replaced with a fixed in-memory fixture.
The app entry, runtime token injection and API client constructor are never run.

The website embeds the resulting 1280 × 800 viewport and scales it proportionally. The parent
sends `orqestria-demo-step` with a phase from 0 through 3; the frame checks source and origin.
The UI is inert to viewers, and CSP prohibits connections. The actual GitPage handles each
scripted expansion, selection and diff. No runtime polling remains after a frame is rendered.

From `packages/ui`:

```
node ../i18n/src/build.ts --silent
npx vitest run test/featureDemo.test.ts
npx tsc -p feature-demo/tsconfig.json --noEmit
npx vite build --config feature-demo/vite.config.ts
```

The build writes only `/tmp/orqestria-feature-demo`. Copy its contents into the account site's
`public/assets/feature-demo/` to update the shipped snapshot. Rebuild when the application's
UI changes; the site does not load desktop source files at runtime. Keep the old generated
bundle available until the replacement is verified. The regular desktop build is unaffected.

Repository creation and local launch use `renderRepositoryProjectPage` and `openLaunchDialog`, with local responses only.

Guided intake, workflows and capacity use `openProjectIntake`, `renderWorkflowsPage`, `renderDashboard` and `QuotaStrip`. Intake stops at the pre-creation review; capacity values are simulated provider reports.
