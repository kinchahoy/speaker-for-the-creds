// request_capability's description and the reply after the owner decides; the wording is in prompts.md. No Pi imports, so host tests load it.
import { render } from "./prompts.ts";

/** The part of GET /_speaker/catalog the texts read. */
type State = { state: string; until?: string | null };
export type CatalogView = {
  secrets?: Record<string, { state?: string; hosts?: string[]; environment?: Record<string, string>; git?: string; release?: unknown }>;
  services?: Record<string, { mcp?: boolean; read?: State; full?: State; about?: string }>;
  groups?: Record<string, { items: string[]; description?: string }>;
  ssh?: { item: string; commands: string[]; knownHosts?: { line: string } }[];
  grants?: { item: string; applying?: boolean; expiresAt?: string | null }[];
  extensions?: Record<string, { tools: string[]; state?: string; description?: string }>;
  mcp?: Record<string, { tools: string[]; state?: string }>;
  browsers?: Record<string, { state?: string; open?: boolean }>;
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
    ...Object.entries(catalog.services ?? {}).flatMap(([name, { mcp, read, full }]) => {
      const rw = full?.state === "granted";
      if (!rw && read?.state !== "granted") return [];
      return [[name, rw ? "rw" : "r", render("use-service", { name, mcp: Boolean(mcp), rw })]];
    }),
    ...(catalog.grants ?? []).flatMap(({ item }) => {
      const [kind, ref, mode] = item.split(":");
      if (kind === "site") return [[ref!, "site", render("use-site")]];
      if (kind === "folder") return [[`/${mode === "rw" ? "space" : "input"}/${ref}`, mode === "rw" ? "rw" : "r", render("use-folder")]];
      if (kind === "ext" || kind === "mcp") return [[item, "tools", (kind === "ext" ? catalog.extensions : catalog.mcp)?.[ref!]?.tools.join(", ") ?? ""]];
      return [];
    }),
    ...(catalog.ssh ?? []).map(({ item, commands }) => [item, "ssh", commands[0] ? bottleSsh(commands[0]) : ""]),
    ...Object.entries(catalog.browsers ?? {}).flatMap(([name, { state, open }]) =>
      state === "granted" ? [[`browser:${name}`, "browser", render("use-browser", { how: browse(name), open: Boolean(open) })]] : [],
    ),
    ...Object.entries(catalog.secrets ?? {}).flatMap(([name, secret]) => {
      if (secret.state !== "granted") return [];
      const [variable, value] = Object.entries(secret.environment ?? {})[0] ?? [];
      return [
        [
          `secret:${name}`,
          "secret",
          render("use-secret", {
            name,
            released: Boolean(secret.release),
            variable: variable ?? "",
            value: value ?? "",
            hosts: secret.hosts ?? [],
            git: secret.git ?? "",
          }),
        ],
      ];
    }),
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
  const rows = [
    ...Object.entries(catalog.services ?? {}).flatMap(([name, { read, full, about }]) => {
      const items = [ask(read) && `${name}.read`, ask(full) && `${name}.full`].filter(Boolean);
      return items.length ? [[items.join(" or "), about ?? ""]] : [];
    }),
    ...Object.entries(catalog.groups ?? {}).map(([name, group]) => [
      `group:${name}`,
      `${group.description ? `${group.description}: ` : ""}${group.items.join(", ")}`,
    ]),
    ...Object.entries(catalog.secrets ?? {}).flatMap(([name, secret]) =>
      ask(secret) ? [[`secret:${name}`, render("about-secret", { hosts: secret.hosts ?? [] })]] : [],
    ),
    ...Object.entries(catalog.extensions ?? {}).flatMap(([name, entry]) => (ask(entry) ? [[`ext:${name}`, entry.description ?? ""]] : [])),
    ...Object.entries(catalog.mcp ?? {}).flatMap(([name, entry]) => (ask(entry) ? [[`mcp:${name}`, entry.tools.join(", ")]] : [])),
    ...Object.entries(catalog.browsers ?? {}).flatMap(([name, entry]) => (ask(entry) ? [[`browser:${name}`, render("about-browser")]] : [])),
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
  if (item.startsWith("secret:")) {
    const secret = catalog.secrets?.[item.slice(7)];
    if (!secret) throw new Error(`speaker's catalog does not show ${item} as granted`);
    if (secret.release) return render("granted-released", { head, name: item.slice(7) });
    const [name, value] = Object.entries(secret.environment ?? {})[0] ?? [];
    if (!name || !value) throw new Error(`speaker's catalog gives no variable for ${item}`);
    return render("granted-secret", { head, name, value, hosts: secret.hosts ?? [], git: secret.git ?? "" });
  }
  if (item.startsWith("folder:")) {
    const [, share, mode] = item.split(":");
    return render("granted-folder", { share, rw: mode === "rw", until: time });
  }
  if (item.startsWith("ssh:")) {
    const command = catalog.ssh?.find((entry) => entry.item === item)?.commands[0];
    return render("granted-ssh", { head, command: command ? bottleSsh(command) : "" });
  }
  if (needsRestart(item)) return render("granted-restart", { head, tools: piToolNames(item, catalog) });
  if (item.startsWith("browser:")) return render("granted-browser", { head, how: browse(item.slice(8)) });
  if (/\.(read|full)$/.test(item)) {
    const service = item.replace(/\.(read|full)$/, "");
    return render("granted-service", { head, service, mcp: Boolean(catalog.services?.[service]?.mcp), full: item.endsWith(".full"), help });
  }
  return render("granted-other", { head });
};

export const deniedLine = (item: string) => render("denied", { item });

/** Items in a request, as a stable key: the same set asked in any order is the same request. */
export const pendingKey = (want: string[]) => [...new Set(want)].sort().join(" ");

/** What the tool answers when speaker has not decided yet. */
export const filedText = (id: number | string, already = false) => render("filed", { id, already });

export const reply = (decision: Decision, catalog: CatalogView, help: Record<string, string> = {}) =>
  [
    ...(decision.granted ?? []).map((item) => grantedLine(item, catalog, decision.expiresAt, help[serviceOf(item)])),
    ...(decision.denied ?? []).map(deniedLine),
  ].join("\n") || render("decided-nothing");

/** The service a `<service>.read|full` item names; any other item gives "". */
export const serviceOf = (item: string) => (/\.(read|full)$/.test(baseOf(item)) ? baseOf(item).replace(/\.(read|full)$/, "") : "");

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
