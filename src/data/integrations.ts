// Integrations (/api/v0/integrations): another service agents reach through
// AgentBus, such as GitHub, with a secret AgentBus adds to each call. The
// cockpit lists them, adds one from a package the service serves, and
// removes one. The types are the parts of the service's replies it shows.

import type { PackageInput } from './packages';
import type { SecretStatus } from '../types';

// tool:read, tool:send or tool:delete.
export interface IntegrationTool {
  name: string;
  kind: string;
  // Absent: the service did not list the tool when the integration was
  // added, and agents do not get it.
  inputs?: Record<string, unknown>;
}

export interface ArgCheck {
  args: string;
  match: string[];
}

export interface Integration {
  name: string;
  title?: string;
  // The secret's name, never its value, and the one version its calls take.
  secret: string;
  secret_version?: string;
  mcp?: { endpoint: string; tools: IntegrationTool[]; checks?: Record<string, ArgCheck[]> };
  http?: { endpoint: string; paths: { name: string; method: string; match: string; kind: string }[] };
  git?: { endpoint: string };
  // With a git form: the path its repositories are served at.
  remote?: string;
  from?: { package: string; version: number };
  added: string;
  // On the add's answer only: tools the service sent with a credential in
  // them, which are not kept.
  refused?: string[];
}

export interface IntegrationPackage {
  package: string;
  version: number;
  title: string;
  // The name the integration will have, so its secret is integration/<name>.
  name: string;
  inputs: { name: string; input: PackageInput }[];
}

export interface IntegrationsApi {
  list: () => Promise<Integration[]>;
  packages: () => Promise<IntegrationPackage[]>;
  add: (pkg: string, inputs: Record<string, string>) => Promise<Integration>;
  remove: (name: string) => Promise<void>;
}

// One request to the service: its JSON, or an error with the API's words and
// its status. An error with no status is a request that got no answer.
export type Ask = (method: string, path: string, body?: unknown) => Promise<unknown>;

const LIST = '/api/v0/integrations';

// Whether the service has the integrations routes in this form, by its
// OpenAPI description.
export function hasIntegrations(openapi: unknown): boolean {
  const d = openapi as {
    paths?: Record<string, Record<string, unknown>>;
    components?: { schemas?: Record<string, { properties?: Record<string, unknown> }> };
  } | null;
  const view = d?.components?.schemas?.IntegrationView?.properties;
  const body = d?.components?.schemas?.IntegrationRequest?.properties;
  return !!(
    d?.paths?.[LIST]?.get &&
    d.paths[LIST].post &&
    d.paths[`${LIST}/{id}`]?.delete &&
    view?.secret_version &&
    view.remote &&
    body?.from &&
    body.with
  );
}

export function integrationsApi(ask: Ask): IntegrationsApi {
  const packageOf = async (name: string): Promise<IntegrationPackage | null> => {
    const p = (await ask('GET', `/api/v0/packages/integration/${encodeURIComponent(name)}`)) as {
      package: string;
      version: number;
      title?: string;
      inputs?: { properties?: Record<string, PackageInput>; required?: string[] };
      spec?: { name?: unknown };
    };
    const made = p.spec?.name;
    // A name the caller fills cannot say which secret to set first.
    if (typeof made !== 'string' || !/^[a-z]+$/.test(made)) return null;
    const props = p.inputs?.properties ?? {};
    // Only what the person must give; the rest keep the package's defaults.
    const inputs = (p.inputs?.required ?? []).filter((n) => props[n] && props[n].default === undefined);
    return { package: p.package, version: p.version, title: p.title || p.package, name: made, inputs: inputs.map((n) => ({ name: n, input: props[n] })) };
  };

  return {
    list: async () => ((await ask('GET', LIST)) as { integrations?: Integration[] }).integrations ?? [],
    packages: async () => {
      const rows = ((await ask('GET', '/api/v0/packages?kind=integration')) as { packages?: { package: string }[] }).packages ?? [];
      const all = await Promise.all(rows.map((r) => packageOf(r.package)));
      return all.filter((p): p is IntegrationPackage => p !== null);
    },
    add: async (pkg, inputs) => (await ask('POST', LIST, { from: { package: pkg }, with: inputs })) as Integration,
    remove: async (name) => {
      await ask('DELETE', `${LIST}/${encodeURIComponent(name)}`);
    },
  };
}

// Whether an integration is ready, and what to do when it is not. ok only for
// what was checked with the token kept now.
export interface Readiness {
  ok: boolean;
  state: string;
  todo?: string;
}

const at = (iso: string | undefined) => (iso ? Date.parse(iso) || 0 : 0);

// readinessOf reads the secret's status (undefined: not set). The service
// uses the token once as it adds an integration, to read its server's tools,
// and never when the token is set again.
export function readinessOf(i: Integration, secret: SecretStatus | undefined): Readiness {
  if (!secret?.set) return { ok: false, state: 'no token', todo: 'Set its token under Tokens.' };
  if (secret.unusable) return { ok: false, state: 'token cannot be used', todo: 'Set its token again under Tokens.' };
  if (!i.secret_version || secret.version !== i.secret_version)
    return { ok: false, state: 'token changed', todo: 'Set its token again under Tokens, so this integration takes it.' };
  const unchecked = 'not checked yet';
  if (!i.mcp) return { ok: false, state: unchecked, todo: 'This one is not checked when it is added. The first call shows whether its token works.' };
  if (!secret.set_at || at(secret.set_at) > at(i.added))
    return { ok: false, state: unchecked, todo: 'A token is checked only when the integration is added. To check this one, remove the integration and add it again with the token.' };
  return { ok: true, state: 'ready' };
}

// The tools agents get, and those the service did not give.
export function toolsOf(i: Integration): { served: IntegrationTool[]; missing: string[] } {
  const all = i.mcp?.tools ?? [];
  return { served: all.filter((t) => t.inputs), missing: all.filter((t) => !t.inputs).map((t) => t.name) };
}

const PR = 'create_pull_request';
export const opensPullRequests = (i: Integration) => toolsOf(i).served.some((t) => t.name === PR);

// Where a pull request may be opened, from the checks AgentBus makes of the
// call; undefined when there is none.
export function pullRequestRule(i: Integration): { repo?: string; head?: string; base?: string } | undefined {
  const checks = i.mcp?.checks?.[PR];
  if (!checks || !opensPullRequests(i)) return undefined;
  const of = (args: string) => checks.find((c) => c.args === args)?.match.join(', ');
  return { repo: of('{owner}/{repo}'), head: of('{head}'), base: of('{base}') };
}
