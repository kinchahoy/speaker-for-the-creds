// request_capability's description and the reply after the owner decides; the wording is in prompts.md. No Pi imports, so host tests load it.
import { render } from "./prompts.ts";

/** The part of GET /_speaker/catalog the texts read. */
export type GrantSpecView = { resource: string; action: string; params: Record<string, string | string[]>; max?: number };
export type CatalogResource = {
  id: string;
  kind: string;
  title?: string;
  actions: string[];
  admissions: Record<string, string>;
  params?: Record<string, { type: string; example?: string | string[]; required?: boolean }>;
  held: {
    id?: string;
    key?: string;
    grant: GrantSpecView;
    expiresAt?: string | null;
    remaining?: number;
    proxyPlaceholder?: string;
    applying?: boolean;
  }[];
  about?: string;
  mcp?: boolean;
  hasBaseUrl?: boolean;
  hosts?: string[];
  env?: string;
  open?: boolean;
  howToUse?: {
    url?: string;
    help?: string;
    env?: Record<string, string>;
    command?: string;
    grants?: { key: string; env: Record<string, string> }[];
    commands?: string[];
    knownHosts?: { line: string };
  };
};
export type CatalogView = {
  resources?: CatalogResource[];
  groups?: Record<string, { items: (string | ({ resource: string; action: string } & Record<string, unknown>))[]; description?: string }>;
  ssh?: { item: string; grant?: GrantSpecView; commands: string[]; knownHosts?: { line: string } }[];
  grants?: { item: string; grant?: GrantSpecView; applying?: boolean; expiresAt?: string | null }[];
  extensions?: Record<string, { tools: string[]; state?: string; description?: string }>;
  mcp?: Record<string, { tools: string[]; state?: string }>;
  requests?: (Decision & { id: string; want: string[] })[];
};
/** The part of POST /_speaker/requests the reply reads. */
export type Decision = { status: string; granted?: string[]; applying?: string[]; denied?: string[]; expiresAt?: string | null };

/** Sent with every model call, so it stays short and fixed (the prompt cache survives grant changes). The lists come back when `want` is empty. */
export const toolDescription = render("tool-request_capability");

/** Rewrite speaker's generic ssh command template for the VM's /run/speaker paths and SSH config. */
export const bottleSsh = (command: string) =>
  command.replace("<known_hosts>", "/run/speaker/known_hosts").replace("<key>", "/run/speaker/ssh_key").replace(/^ssh /, "ssh -F /run/speaker/ssh_config ");

/** A logged-in browser site's first command; its refs feed click, fill and type. */
const browse = (site: string) => render("browse", { site });

/** One line per thing the agent holds, each with the exact way to use it. */
export const accessBlock = (catalog: CatalogView) => {
  const rows: string[][] = [
    ...(catalog.resources ?? []).flatMap((r) => {
      if (!r.held.length) return [];
      const rw = r.held.some((h) => h.grant.action === "write");
      if (r.kind === "http") {
        const out: string[][] = [];
        if (r.hasBaseUrl) out.push([r.id, rw ? "rw" : "r", render("use-service", { name: r.id, mcp: Boolean(r.mcp), rw })]);
        if (r.hosts?.length && r.howToUse?.env) {
          const [variable, value] = Object.entries(r.howToUse.env)[0] ?? [];
          if (variable && value) out.push([r.id, "proxy", render("use-secret", { name: r.id, released: false, variable, value, hosts: r.hosts, git: "" })]);
        }
        return out;
      }
      if (r.kind === "folder")
        return r.held.map((h) => [`/${h.grant.action === "write" ? "space" : "input"}/${r.id}`, h.grant.action === "write" ? "rw" : "r", render("use-folder")]);
      if (r.kind === "secret") return [[r.id, "secret", render("use-secret", { name: r.id, released: true, variable: "", value: "", hosts: [], git: "" })]];
      if (r.kind === "browser") return [[r.id, "browser", render("use-browser", { how: browse(r.id), open: Boolean(r.open) })]];
      return [];
    }),
    ...(catalog.grants ?? []).flatMap(({ item }) => {
      const [kind, ref] = item.split(":");
      if (kind === "site") return [[ref!, "site", render("use-site")]];
      if (kind === "ext" || kind === "mcp") return [[item, "tools", (kind === "ext" ? catalog.extensions : catalog.mcp)?.[ref!]?.tools.join(", ") ?? ""]];
      return [];
    }),
    ...(catalog.ssh ?? [])
      .filter((entry) => entry.commands[0]?.startsWith("ssh "))
      .map(({ item, commands }) => [item, "ssh", commands[0] ? bottleSsh(commands[0]) : ""]),
  ];
  const width = Math.max(0, ...rows.map(([name]) => name!.length));
  return [
    render("holding"),
    ...(rows.length ? rows.map(([name, mode, how]) => `${name!.padEnd(width)}  ${mode!.padEnd(6)}  ${how}`) : [render("holding-nothing")]),
    ...(catalog.requests ?? []).filter((request) => request.status === "pending").map((request) => render("waiting", { want: request.want })),
  ].join("\n");
};

/** What can still be asked for, one line each with what it is for. */
export const askList = (catalog: CatalogView) => {
  const ask = (state?: { state?: string }) => state && state.state !== "granted" && state.state !== "never";
  const rows: string[][] = [
    ...(catalog.resources ?? []).flatMap((r) => {
      const askable = r.actions.filter(
        (action) => r.admissions[action] === "ask" && !r.held.some((h) => h.grant.action === action && Object.keys(h.grant.params).length === 0),
      );
      if (!askable.length) return [];
      const item = askable.map((action) => `${r.id}.${action}`).join(" or ");
      const about =
        r.kind === "secret"
          ? (r.about ?? render("about-secret", { hosts: [] }))
          : r.kind === "browser"
            ? (r.about ?? render("about-browser"))
            : r.hosts?.length
              ? r.about
                ? `${r.about} (${render("about-secret", { hosts: r.hosts })})`
                : render("about-secret", { hosts: r.hosts })
              : (r.about ?? "");
      return [[item, about]];
    }),
    ...Object.entries(catalog.groups ?? {}).map(([name, group]) => [
      `group:${name}`,
      `${group.description ? `${group.description}: ` : ""}${group.items
        .map((item) => (typeof item === "string" ? item : `${item.resource}.${item.action}`))
        .join(", ")}`,
    ]),
    ...Object.entries(catalog.extensions ?? {}).flatMap(([name, entry]) => (ask(entry) ? [[`ext:${name}`, entry.description ?? ""]] : [])),
    ...Object.entries(catalog.mcp ?? {}).flatMap(([name, entry]) => (ask(entry) ? [[`mcp:${name}`, entry.tools.join(", ")]] : [])),
  ];
  return [...rows.map(([item, about]) => (about ? `${item}: ${about}` : item)), render("ask-always")].join("\n");
};

const until = (iso: string | null | undefined, now = Date.now()) => {
  if (!iso) return "";
  const date = new Date(iso);
  const stamp = date.toISOString();
  return `${date.getTime() - now > 20 * 3_600_000 ? `${stamp.slice(0, 10)} ` : ""}${stamp.slice(11, 16)}`;
};

/** Items only a Pi restart can bring in force. */
export const needsRestart = (item: string) => item.startsWith("ext:") || item.startsWith("mcp:");

/** Pi's name for an MCP tool; ext tools keep their own names. */
export const piToolNames = (item: string, catalog: CatalogView) => {
  const kind = item.slice(0, item.indexOf(":"));
  const id = item.slice(item.indexOf(":") + 1);
  const piName = (text: string) => text.replace(/[^A-Za-z0-9_]/g, "_");
  if (kind === "ext") return catalog.extensions?.[id]?.tools ?? [];
  if (kind === "mcp") return (catalog.mcp?.[id]?.tools ?? []).map((tool) => `mcp__${piName(id)}__${piName(tool)}`);
  return [];
};

/** What changed in Pi's ext:/mcp: loadout at a restart, written by bottle to /etc/bottle/change.json. `id` rises with each change. */
export type GrantChange = { id: number; added: string[]; removed: string[]; tools: { added: string[]; removed: string[] } };

/** The one message the agent gets after a restart: what loaded, what did not (`active` is Pi's active tool list), and what is gone. */
export const changeMessage = (change: GrantChange, active: string[]) => {
  const present = new Set(active);
  const loaded = change.tools.added.filter((name) => present.has(name));
  const missing = change.tools.added.filter((name) => !present.has(name));
  const gone = [...change.removed, ...change.tools.removed];
  return [
    render("restarted"),
    ...(change.added.length ? [render("restart-available", { loaded, added: change.added })] : []),
    ...(missing.length ? [render("restart-missing", { missing })] : []),
    ...(gone.length ? [render("restart-removed", { gone })] : []),
  ].join(" ");
};

/** A service item may end in `[conditions]`; its name is what comes before. */
const baseOf = (item: string) => item.replace(/\[.*\]$/s, "");

/** One line for a granted item. `help` is the service notes from GET /_speaker/help/<service>, if any. */
export const grantedLine = (granted: string, catalog: CatalogView, expiresAt?: string | null, help = "") => {
  const item = baseOf(granted);
  const time = until(expiresAt);
  const head = render("granted-head", { item: granted, until: time });
  if (item.startsWith("site:")) return render("granted-site", { head, host: item.slice(5) });
  if (needsRestart(item)) return render("granted-restart", { head, tools: piToolNames(item, catalog) });
  const dot = item.indexOf(".");
  if (dot !== -1) {
    const resource = item.slice(0, dot);
    const action = item.slice(dot + 1);
    const res = catalog.resources?.find((entry) => entry.id === resource);
    if (res?.kind === "secret") return render("granted-released", { head, name: resource });
    if (res?.kind === "folder") return render("granted-folder", { share: resource, rw: action === "write", until: time });
    if (res?.kind === "ssh") {
      const command = catalog.ssh?.find((entry) => entry.item === granted || entry.grant?.resource === resource)?.commands[0];
      return render("granted-ssh", { head, command: command ? bottleSsh(command) : "" });
    }
    if (res?.kind === "browser") return render("granted-browser", { head, how: browse(resource) });
    if (res?.kind === "http" || action === "read" || action === "write") {
      if (!res?.hasBaseUrl && res?.hosts?.length && res.howToUse?.env) {
        const [name, value] = Object.entries(res.howToUse.env)[0] ?? [];
        if (name && value) return render("granted-secret", { head, name, value, hosts: res.hosts, git: "" });
      }
      return render("granted-service", { head, service: resource, mcp: Boolean(res?.mcp), full: action === "write", help });
    }
  }
  return render("granted-other", { head });
};

export const deniedLine = (item: string) => render("denied", { item });

/** Items in a request, as a stable key: the same set asked in any order is the same request. */
export const pendingKey = (want: unknown[]) => [...new Set(want.map((w) => (typeof w === "string" ? w : JSON.stringify(w))))].sort().join(" ");

/** What the tool answers when speaker has not decided yet. */
export const filedText = (id: number | string, already = false) => render("filed", { id, already });

export const reply = (decision: Decision, catalog: CatalogView, help: Record<string, string> = {}) =>
  [
    ...(decision.granted ?? []).map((item) => grantedLine(item, catalog, decision.expiresAt, help[serviceOf(item)])),
    ...(decision.denied ?? []).map(deniedLine),
  ].join("\n") || render("decided-nothing");

/** The resource a `<resource>.<action>` item names; any singleton (`site:`, `ext:`, `mcp:`) gives "". */
export const serviceOf = (item: string) => {
  const base = baseOf(item);
  if (base.startsWith("site:") || base.startsWith("ext:") || base.startsWith("mcp:") || base.startsWith("host:")) return "";
  const dot = base.indexOf(".");
  return dot === -1 ? "" : base.slice(0, dot);
};

/** What the agent was last told: requests waiting for the owner (id: items) and the items it held. */
export type Known = { pending: Record<string, string[]>; held: string[] };

/** Grants in force; ext: and mcp: count at once (they load when Pi restarts, and the restart says so). */
export const known = (catalog: CatalogView): Known => ({
  pending: Object.fromEntries((catalog.requests ?? []).filter((request) => request.status === "pending").map((request) => [request.id, request.want])),
  held: (catalog.grants ?? []).filter((grant) => !grant.applying || needsRestart(grant.item)).map((grant) => grant.item),
});

/**
 * What changed since `before`, one line each: decided requests, items the owner gave or that ended outside a request, in
 * that order. `help` holds the notes of each newly granted service. Empty when nothing changed.
 */
export const changeLines = (before: Known, catalog: CatalogView, help: Record<string, string> = {}) => {
  const now = known(catalog);
  const lines: string[] = [];
  const covered = new Set<string>();
  for (const [id, want] of Object.entries(before.pending)) {
    if (now.pending[id]) continue;
    const request = catalog.requests?.find((entry) => entry.id === id);
    if (!request) lines.push(render("request-lost", { id, want }));
    else if (request.status === "expired") lines.push(render("request-expired", { want }));
    else {
      const granted = [...(request.granted ?? []), ...(request.applying ?? [])];
      for (const item of granted) covered.add(item);
      lines.push(reply({ ...request, granted }, catalog, help));
    }
  }
  const expiry = (item: string) => catalog.grants?.find((grant) => grant.item === item)?.expiresAt;
  for (const item of now.held.filter((entry) => !before.held.includes(entry) && !covered.has(entry)))
    lines.push(grantedLine(item, catalog, expiry(item), help[serviceOf(item)]));
  const ended = before.held.filter((item) => !now.held.includes(item));
  if (ended.length) lines.push(render("ended", { ended }));
  return lines;
};
