/** Compose configuration evidence, not observed traffic. No environment values leave this module. */
import { object } from './topologyInventory.ts';

type Service = Record<string, unknown>;
const environment = (value: unknown): Record<string, unknown> => Array.isArray(value)
  ? Object.fromEntries(value.filter((v): v is string => typeof v === 'string').map(v => {
    const at = v.indexOf('=');
    return at < 0 ? [v, null] : [v.slice(0, at), v.slice(at + 1)];
  })) : object(value);

/** Supported topology fields follow extends merge semantics; unsupported sequence mappings stay partial. */
export function mergeComposeService(base: Service, service: Service): Service | undefined {
  if (['volumes', 'secrets', 'configs', 'devices'].some(k => base[k] !== undefined || service[k] !== undefined)) return;
  const merged: Service = { ...base, ...service, environment: { ...environment(base.environment), ...environment(service.environment) } };
  for (const key of ['ports', 'expose']) {
    if (base[key] === undefined && service[key] === undefined) continue;
    if ((base[key] !== undefined && !Array.isArray(base[key])) || (service[key] !== undefined && !Array.isArray(service[key]))) return;
    try {
      merged[key] = [...new Map([...(base[key] as unknown[] ?? []), ...(service[key] as unknown[] ?? [])].map(value => [JSON.stringify(value), value])).values()];
    } catch { return; }
  }
  if (base.build && service.build && typeof base.build === 'object' && typeof service.build === 'object') merged.build = { ...object(base.build), ...object(service.build) };
  delete merged.extends;
  return merged;
}

function networks(service: Service): string[] {
  if (service.network_mode) return [];
  if (service.networks === undefined) return ['default'];
  return Array.isArray(service.networks) ? service.networks.filter((v): v is string => typeof v === 'string') : Object.keys(object(service.networks));
}

export function configuredConnections(services: Array<[string, unknown]>, partial: () => void): Array<{ from: string; to: string }> {
  const edges: Array<{ from: string; to: string }> = [];
  for (const [name, raw] of services) {
    const service = object(raw);
    if (service.env_file) partial(); // Never load secrets or assume their values.
    const entries = Object.entries(environment(service.environment));
    if (entries.length > 200) partial();
    for (const [key, value] of entries.slice(0, 200)) {
      if (!/(?:^|_)(?:HOST|HOSTNAME|URL|URI|DSN|ENDPOINT|BROKERS)$/.test(key)) continue;
      if (typeof value !== 'string' || value.includes('$')) { partial(); continue; }
      if (value.length > 4096) { partial(); continue; }
      for (const endpoint of value.split(',').slice(0, 20)) {
        let host: string;
        try {
          host = new URL(endpoint.includes('://') ? endpoint.trim() : `tcp://${endpoint.trim()}`).hostname.toLowerCase();
        } catch { partial(); continue; }
        const matches = services.filter(([target, targetRaw]) => {
          if (target === name) return false;
          const other = object(targetRaw);
          return networks(service).some(network => networks(other).includes(network) &&
            (target.toLowerCase() === host || other.container_name === host ||
              (Array.isArray(object(object(other.networks)[network]).aliases) &&
                (object(object(other.networks)[network]).aliases as unknown[]).includes(host))));
        });
        if (matches.length > 1) { partial(); continue; }
        const target = matches[0]?.[0];
        if (target && !edges.some(e => e.from === name && e.to === target)) edges.push({ from: name, to: target });
      }
    }
  }
  return edges;
}
