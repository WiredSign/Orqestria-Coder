/**
 * Where the value of an environment variable comes from (design D35), decided from its name alone:
 * `platform` (set by the host or the adapter, never asked), `derived` (filled from the database the
 * plan creates or connects), `generated` (made by the engine, in the framework's format) and
 * `person` (a third-party key the person has to give). Anything unrecognised is `person`: asking is
 * the safe mistake, a made-up value for a key issued elsewhere would only fail later.
 */
import type { EnvName } from './types.ts';

/** Names the host or the adapter sets. */
const PLATFORM_NAMES = new Set(['PORT', 'HOST', 'HOSTNAME', 'NODE_ENV', 'CI', 'APP_ENV', 'APP_DEBUG', 'APP_URL', 'NEXTAUTH_URL', 'NEXT_RUNTIME', 'RAILS_ENV',
  'ORQESTRIA_RELEASE_ID', 'ORQESTRIA_RELEASE', 'ORQESTRIA_METRICS_TOKEN']);
const PLATFORM_PREFIX = /^(?:NEXT_PUBLIC_)?VERCEL_/;

/** Connection details of the database (and cache) the plan creates or connects. */
const DERIVED = /^(?:DB_[A-Z0-9_]+|DATABASE_[A-Z0-9_]+|DIRECT_URL|POSTGRES_[A-Z0-9_]+|PG(?:HOST|PORT|USER|PASSWORD|DATABASE)|MYSQL_[A-Z0-9_]+|MONGO(?:DB)?_(?:URI|URL)|REDIS_(?:URL|HOST|PORT|PASSWORD|USERNAME|DB))$/;

/** Secrets of the app itself, in the base64 format Auth.js documents. */
const BASE64_SECRET = /^(?:NEXTAUTH|AUTH)_SECRET$/;
/** Secrets of the app itself, in hex. */
const OWN_SECRET = /^(?:SECRET_KEY(?:_BASE)?|APP_SECRET|ENCRYPTION_KEY|(?:[A-Z0-9]+_)*(?:SESSION|COOKIE|JWT|CSRF|SIGNING|ENCRYPTION)_(?:SECRET|KEY))$/;
/** A `*_SECRET` that a service issued (a client secret, a webhook secret): it cannot be made up. */
const ISSUED_ELSEWHERE = /(?:^|_)(?:CLIENT|WEBHOOK|API|OAUTH|CONSUMER|PRIVATE|STRIPE|PAYPAL|GITHUB|GITLAB|GOOGLE|FACEBOOK|TWITTER|LINKEDIN|SLACK|TWILIO|SENDGRID|MAILGUN|AWS|AZURE|OPENAI|ANTHROPIC|SENTRY|PUSHER|SHOPIFY|DISCORD|APPLE|AUTH0|OKTA|CLERK|SUPABASE|FIREBASE|PADDLE|MOLLIE|ADYEN)(?:_|$)/;

type Classified = Pick<EnvName, 'class' | 'format'>;

/** The class of an env name, and for a generated one the format the engine makes it in. `framework` is the detected framework id, or null. */
export function classifyEnv(name: string, framework: string | null): Classified {
  const upper = name.toUpperCase();
  if (PLATFORM_NAMES.has(upper) || PLATFORM_PREFIX.test(upper)) return { class: 'platform' };
  if (DERIVED.test(upper)) return { class: 'derived' };
  if (upper === 'APP_KEY') return { class: 'generated', format: framework === 'laravel' ? 'laravel_app_key' : 'hex32' };
  if (BASE64_SECRET.test(upper)) return { class: 'generated', format: 'base64_32' };
  if (OWN_SECRET.test(upper) || (upper.endsWith('_SECRET') && !ISSUED_ELSEWHERE.test(upper))) return { class: 'generated', format: 'hex32' };
  return { class: 'person' };
}
