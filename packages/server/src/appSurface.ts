/**
 * Application surface map: which parts an application is made of (frontend, backend, database,
 * authentication, external integrations, cloud), how they connect, and which of them a security
 * finding touches. Everything is derived from the project's own dependency manifests.
 */
import type { ProjectComponent, SecurityFindingStatus, SecuritySeverity } from './security.ts';

export type AppSurfaceKind = 'internet' | 'frontend' | 'backend' | 'auth' | 'database' | 'integration' | 'cloud' | 'service' | 'worker' | 'queue' | 'gateway' | 'endpoint' | 'controller' | 'logic' | 'repository' | 'model' | 'module';

export interface AppSurfaceNodeView {
  id: string;
  kind: AppSurfaceKind;
  /** Product names that revealed this part (`React · Vite`); null when only a finding placed it here. */
  tech: string | null;
  packages: string[];
  exposure: 'public' | 'internal' | 'unknown' | 'host' | 'local';
  name?: string;
  parentId?: string;
  source?: string;
  evidence?: 'declared' | 'inferred';
  /** Active findings only; resolved and dismissed ones no longer light the node up. */
  findingIds: string[];
  severity: SecuritySeverity | null;
}

export interface AppSurfaceEdgeView {
  from: string;
  to: string;
  kind: 'flow' | 'hosts' | 'dependency' | 'reference';
  evidence?: 'declared' | 'inferred';
  source?: string;
  atRisk: boolean;
}

export interface AppSurfaceView {
  projectId: string;
  projectName: string;
  nodes: AppSurfaceNodeView[];
  edges: AppSurfaceEdgeView[];
  issues?: Array<{ source: string; code: 'invalid' | 'unsupported' | 'limit' | 'unscanned' }>;
}

export interface AppSurfaceFindingInput {
  id: string;
  packageName: string;
  ecosystem?: string;
  installedVersion?: string;
  severity: SecuritySeverity;
  status: SecurityFindingStatus;
}

type Rule = { kind: Exclude<AppSurfaceKind, 'internet'>; tech: string; match: (name: string) => boolean };

const is = (...names: string[]) => (name: string) => names.includes(name);
const scope = (...prefixes: string[]) => (name: string) => prefixes.some((p) => name.startsWith(p));

// Product names are not translated.
const RULES: readonly Rule[] = [
  { kind: 'frontend', tech: 'Next.js', match: is('next') },
  { kind: 'frontend', tech: 'Nuxt', match: is('nuxt') },
  { kind: 'frontend', tech: 'SvelteKit', match: is('@sveltejs/kit') },
  { kind: 'frontend', tech: 'React', match: is('react') },
  { kind: 'frontend', tech: 'Vue', match: is('vue') },
  { kind: 'frontend', tech: 'Svelte', match: is('svelte') },
  { kind: 'frontend', tech: 'Angular', match: is('@angular/core') },
  { kind: 'frontend', tech: 'Solid', match: is('solid-js') },
  { kind: 'frontend', tech: 'Preact', match: is('preact') },
  { kind: 'frontend', tech: 'Astro', match: is('astro') },
  { kind: 'frontend', tech: 'Alpine.js', match: is('alpinejs') },
  { kind: 'frontend', tech: 'Livewire', match: is('livewire/livewire') },
  { kind: 'frontend', tech: 'Inertia', match: scope('@inertiajs/', 'inertiajs/') },
  { kind: 'backend', tech: 'Next.js', match: is('next') },
  { kind: 'backend', tech: 'Nuxt', match: is('nuxt') },
  { kind: 'backend', tech: 'SvelteKit', match: is('@sveltejs/kit') },
  { kind: 'backend', tech: 'Express', match: is('express') },
  { kind: 'backend', tech: 'Fastify', match: is('fastify') },
  { kind: 'backend', tech: 'Koa', match: is('koa') },
  { kind: 'backend', tech: 'Hono', match: is('hono') },
  { kind: 'backend', tech: 'NestJS', match: is('@nestjs/core') },
  { kind: 'backend', tech: 'Laravel', match: is('laravel/framework') },
  { kind: 'backend', tech: 'Symfony', match: is('symfony/http-kernel') },
  { kind: 'backend', tech: 'Django', match: is('django') },
  { kind: 'backend', tech: 'Flask', match: is('flask') },
  { kind: 'backend', tech: 'FastAPI', match: is('fastapi') },
  { kind: 'backend', tech: 'Actix', match: is('actix-web') },
  { kind: 'backend', tech: 'Axum', match: is('axum') },
  { kind: 'backend', tech: 'Rocket', match: is('rocket') },
  { kind: 'auth', tech: 'Auth.js', match: is('next-auth', '@auth/core') },
  { kind: 'auth', tech: 'Passport', match: is('passport') },
  { kind: 'auth', tech: 'Clerk', match: scope('@clerk/') },
  { kind: 'auth', tech: 'Auth0', match: scope('@auth0/') },
  { kind: 'auth', tech: 'Lucia', match: is('lucia') },
  { kind: 'auth', tech: 'Better Auth', match: is('better-auth') },
  { kind: 'auth', tech: 'Keycloak', match: is('keycloak-js') },
  { kind: 'auth', tech: 'Sanctum', match: is('laravel/sanctum') },
  { kind: 'auth', tech: 'Laravel Passport', match: is('laravel/passport') },
  { kind: 'auth', tech: 'Fortify', match: is('laravel/fortify') },
  { kind: 'auth', tech: 'allauth', match: is('django-allauth') },
  { kind: 'auth', tech: 'Authlib', match: is('authlib') },
  { kind: 'auth', tech: 'JWT', match: is('jsonwebtoken', 'jose', 'tymon/jwt-auth', 'pyjwt', 'firebase/php-jwt') },
  { kind: 'database', tech: 'PostgreSQL', match: is('pg', 'postgres', '@neondatabase/serverless', 'psycopg2', 'psycopg2-binary', 'psycopg') },
  { kind: 'database', tech: 'MySQL', match: is('mysql', 'mysql2', 'pymysql', 'mysqlclient') },
  { kind: 'database', tech: 'SQLite', match: is('sqlite3', 'better-sqlite3') },
  { kind: 'database', tech: 'MongoDB', match: is('mongodb', 'mongoose', 'pymongo') },
  { kind: 'database', tech: 'Redis', match: is('redis', 'ioredis') },
  { kind: 'database', tech: 'Supabase', match: is('@supabase/supabase-js') },
  { kind: 'database', tech: 'Prisma', match: is('@prisma/client', 'prisma') },
  { kind: 'database', tech: 'Drizzle', match: is('drizzle-orm') },
  { kind: 'database', tech: 'TypeORM', match: is('typeorm') },
  { kind: 'database', tech: 'Sequelize', match: is('sequelize') },
  { kind: 'database', tech: 'Knex', match: is('knex') },
  { kind: 'database', tech: 'Doctrine', match: is('doctrine/orm', 'doctrine/dbal') },
  { kind: 'database', tech: 'SQLAlchemy', match: is('sqlalchemy') },
  { kind: 'database', tech: 'SQLx', match: is('sqlx') },
  { kind: 'database', tech: 'Diesel', match: is('diesel') },
  { kind: 'integration', tech: 'Stripe', match: (n) => n === 'stripe' || n === 'stripe/stripe-php' || n.startsWith('@stripe/') },
  { kind: 'integration', tech: 'PayPal', match: scope('@paypal/') },
  { kind: 'integration', tech: 'OpenAI', match: (n) => n === 'openai' || n.startsWith('openai-php/') },
  { kind: 'integration', tech: 'Anthropic', match: is('@anthropic-ai/sdk', 'anthropic') },
  { kind: 'integration', tech: 'Twilio', match: is('twilio', 'twilio/sdk') },
  { kind: 'integration', tech: 'SendGrid', match: scope('@sendgrid/') },
  { kind: 'integration', tech: 'Resend', match: is('resend') },
  { kind: 'integration', tech: 'Mailgun', match: is('mailgun.js', 'mailgun/mailgun-php') },
  { kind: 'integration', tech: 'Nodemailer', match: is('nodemailer') },
  { kind: 'integration', tech: 'Slack', match: scope('@slack/') },
  { kind: 'integration', tech: 'Google APIs', match: is('googleapis') },
  { kind: 'integration', tech: 'Sentry', match: (n) => n.startsWith('@sentry/') || n === 'sentry/sentry-laravel' || n === 'sentry-sdk' },
  { kind: 'integration', tech: 'PostHog', match: is('posthog-js', 'posthog-node') },
  { kind: 'cloud', tech: 'AWS', match: (n) => n === 'aws-sdk' || n === 'boto3' || n.startsWith('@aws-sdk/') },
  { kind: 'cloud', tech: 'Azure', match: scope('@azure/') },
  { kind: 'cloud', tech: 'Google Cloud', match: scope('@google-cloud/', 'google-cloud-') },
  { kind: 'cloud', tech: 'Firebase', match: is('firebase', 'firebase-admin') },
  { kind: 'cloud', tech: 'Vercel', match: scope('@vercel/') },
  { kind: 'cloud', tech: 'Netlify', match: scope('@netlify/') },
  { kind: 'cloud', tech: 'Cloudflare', match: (n) => n === 'wrangler' || n.startsWith('@cloudflare/') },
];

const KIND_ORDER: readonly AppSurfaceKind[] = ['internet', 'frontend', 'backend', 'auth', 'database', 'integration', 'cloud'];
const SEVERITY_RANK: Record<SecuritySeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const MAX_TECH_NAMES = 2;

/** Builds one project's surface map; findings land on the part their package belongs to. */
export function buildAppSurface(input: {
  projectId: string;
  projectName: string;
  components: readonly ProjectComponent[];
  findings: readonly AppSurfaceFindingInput[];
}): AppSurfaceView {
  // Lockfiles also list transitive packages; when the project names its own dependencies, only those
  // describe what the application is built from.
  const direct = input.components.filter((c) => c.direct);
  const names = (direct.length > 0 ? direct : input.components).map((c) => c.name.toLowerCase());

  const nodes = new Map<string, AppSurfaceNodeView & { techs: string[] }>();
  const nodeFor = (kind: AppSurfaceKind, tech: string | null): AppSurfaceNodeView & { techs: string[] } => {
    const id = kind === 'integration' && tech ? `integration-${tech.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : kind;
    let node = nodes.get(id);
    if (!node) {
      node = { id, kind, tech: null, techs: [], packages: [], exposure: 'internal', findingIds: [], severity: null };
      nodes.set(id, node);
    }
    if (tech && !node.techs.includes(tech)) node.techs.push(tech);
    return node;
  };

  for (const name of names) {
    for (const rule of RULES) {
      if (!rule.match(name)) continue;
      const node = nodeFor(rule.kind, rule.tech);
      if (!node.packages.includes(name)) node.packages.push(name);
    }
  }

  for (const f of input.findings) {
    if (f.status === 'resolved' || f.status === 'dismissed') continue;
    const pkg = f.packageName.toLowerCase();
    const owner =
      [...nodes.values()].find((n) => n.kind !== 'frontend' && n.kind !== 'backend' && n.packages.includes(pkg)) ??
      [...nodes.values()].find((n) => n.packages.includes(pkg));
    const rule = RULES.find((r) => r.match(pkg));
    // A package no rule knows is application code the backend runs.
    const node = owner ?? (rule ? nodeFor(rule.kind, rule.tech) : nodeFor('backend', null));
    if (!node.packages.includes(pkg)) node.packages.push(pkg);
    node.findingIds.push(f.id);
    if (node.severity === null || SEVERITY_RANK[f.severity] < SEVERITY_RANK[node.severity]) node.severity = f.severity;
  }

  const has = (id: string) => nodes.has(id);
  const integrations = [...nodes.values()].filter((n) => n.kind === 'integration').map((n) => n.id);
  const entry = has('frontend') ? 'frontend' : has('backend') ? 'backend' : null;
  const hub = has('backend') ? 'backend' : entry;

  const edges: Array<Omit<AppSurfaceEdgeView, 'atRisk'>> = [];
  const publicIds = ['frontend', 'backend'].filter(has);
  if (publicIds.length > 0) {
    nodeFor('internet', null);
    for (const id of publicIds) edges.push({ from: 'internet', to: id, kind: 'flow' });
  }
  if (has('frontend') && has('backend')) edges.push({ from: 'frontend', to: 'backend', kind: 'flow' });
  if (hub) {
    for (const id of ['auth', 'database', ...integrations].filter(has)) edges.push({ from: hub, to: id, kind: 'flow' });
    if (has('cloud')) edges.push({ from: 'cloud', to: hub, kind: 'hosts' });
  }
  for (const id of publicIds) nodes.get(id)!.exposure = 'public';
  if (has('internet')) nodes.get('internet')!.exposure = 'public';

  const affected = (id: string) => (nodes.get(id)?.findingIds.length ?? 0) > 0;
  const ordered = [...nodes.values()].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  return {
    projectId: input.projectId,
    projectName: input.projectName,
    nodes: ordered.map(({ techs, ...node }) => ({ ...node, tech: techs.length > 0 ? techs.slice(0, MAX_TECH_NAMES).join(' · ') : null })),
    edges: edges.map((e) => ({ ...e, atRisk: affected(e.from) || affected(e.to) })),
  };
}
