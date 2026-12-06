// Pure text for request_capability: its description and the reply after the owner decides. No Pi imports, so host tests load it.

/** The part of GET /_speaker/catalog the texts read. */
type State = { state: string; until?: string | null };
export type CatalogView = {
  secrets?: Record<string, { state?: string; hosts: string[]; environment?: Record<string, string>; git?: string; release?: unknown }>;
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

/** Sent once, in the briefing ("Access"). */
export const FIXED_GUIDANCE = [
  "`request_capability` asks the owner for capabilities (access grants) you lack and returns at once; decisions and grant changes arrive as `[speaker]` messages.",
  "`speaker [--all] [-H 'Name: value'] [METHOD] <service>/<path> [body | @file]` calls a granted service (auto-encoding paths).",
  "Unapproved websites answer 403 at the proxy (`site:<hostname>` opens one). Calling an ungranted service also files a request.",
].join("\n");

/** Sent with every model call, so it stays short and fixed (the prompt cache survives grant changes). The lists come back when `want` is empty. */
export const toolDescription =
  "Ask the owner for capabilities (`site:<hostname>`, `<service>.read`, `<service>.full`, `secret:<NAME>`, `browser:<site>`, `folder:<share>[:rw]`, `ssh:<target>`, `ext:<id>`, `mcp:<id>`, `group:<name>`). Returns at once; the decision arrives as `[speaker]`. Pass `want: []` to list held, pending, and available items.";

/** Rewrite speaker's generic ssh command template for the VM's /run/speaker paths and SSH config. */
export const bottleSsh = (command: string) =>
  command.replace("<known_hosts>", "/run/speaker/known_hosts").replace("<key>", "/run/speaker/ssh_key").replace(/^ssh /, "ssh -F /run/speaker/ssh_config ");

/** A logged-in browser site's first command; its refs feed click, fill and type. */
const browse = (site: string) =>
  `speaker POST _speaker/browser/${site} '{"args":["snapshot","-i"]}', then '{"args":["click","@e1"]}' (or fill, type, press, open, screenshot)`;

/** One line per thing the agent holds, each with the exact way to use it. */
export const accessBlock = (catalog: CatalogView) => {
  const rows: string[][] = [
    ...Object.entries(catalog.services ?? {}).flatMap(([name, { mcp, read, full }]) => {
      const rw = full?.state === "granted";
      if (!rw && read?.state !== "granted") return [];
      return [
        [
          name,
          rw ? "rw" : "r",
          mcp
            ? `speaker POST ${name} '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`
            : `speaker ${rw ? "<METHOD> " : ""}${name}/<path>${rw ? " [json-body]" : ""}`,
        ],
      ];
    }),
    ...(catalog.grants ?? []).flatMap(({ item }) => {
      const [kind, ref, mode] = item.split(":");
      if (kind === "site") return [[ref!, "site", "use it directly"]];
      if (kind === "folder") return [[`/${mode === "rw" ? "space" : "input"}/${ref}`, mode === "rw" ? "rw" : "r", "folder"]];
      if (kind === "ext" || kind === "mcp") return [[item, "tools", (kind === "ext" ? catalog.extensions : catalog.mcp)?.[ref!]?.tools.join(", ") ?? ""]];
      return [];
    }),
    ...(catalog.ssh ?? []).map(({ item, commands }) => [item, "ssh", commands[0] ? bottleSsh(commands[0]) : ""]),
    ...Object.entries(catalog.browsers ?? {}).flatMap(([name, { state, open }]) =>
      state === "granted" ? [[`browser:${name}`, "browser", `${browse(name)}${open ? "" : " (not open yet: the owner opens it)"}`]] : [],
    ),
    ...Object.entries(catalog.secrets ?? {}).flatMap(([name, secret]) => {
      if (secret.state !== "granted") return [];
      const [variable, value] = Object.entries(secret.environment ?? {})[0] ?? [];
      return [
        [
          `secret:${name}`,
          "secret",
          secret.release
            ? `speaker _speaker/secrets/${name}`
            : `${variable}=${value} <command> (for ${secret.hosts.join(", ")})${secret.git ? ` · ${secret.git}` : ""}`,
        ],
      ];
    }),
  ];
  const width = Math.max(0, ...rows.map(([name]) => name!.length));
  return [
    "What you hold:",
    ...(rows.length ? rows.map(([name, mode, how]) => `${name!.padEnd(width)}  ${mode!.padEnd(6)}  ${how}`) : ["nothing yet"]),
    ...(catalog.requests ?? []).filter((request) => request.status === "pending").map((request) => `Waiting for the owner: ${request.want.join(", ")}.`),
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
    ...Object.entries(catalog.secrets ?? {}).flatMap(([name, secret]) => (ask(secret) ? [[`secret:${name}`, `a token for ${secret.hosts.join(", ")}`]] : [])),
    ...Object.entries(catalog.extensions ?? {}).flatMap(([name, entry]) => (ask(entry) ? [[`ext:${name}`, entry.description ?? ""]] : [])),
    ...Object.entries(catalog.mcp ?? {}).flatMap(([name, entry]) => (ask(entry) ? [[`mcp:${name}`, entry.tools.join(", ")]] : [])),
    ...Object.entries(catalog.browsers ?? {}).flatMap(([name, entry]) => (ask(entry) ? [[`browser:${name}`, "a website the owner signed in to"]] : [])),
    ["site:<hostname>", "HTTPS/HTTP access to a host (or *.domain)"],
    ["folder:<share> or folder:<share>:rw", "mount a named shared folder at /input/<share> or /space/<share>"],
    ["ssh:<target>", "run commands on a named SSH host"],
  ];
  return rows.map(([item, about]) => (about ? `${item}: ${about}` : item)).join("\n");
};

const until = (iso: string | null | undefined, now = Date.now()) => {
  if (!iso) return "";
  const date = new Date(iso);
  const stamp = date.toISOString();
  return ` until ${date.getTime() - now > 20 * 3_600_000 ? `${stamp.slice(0, 10)} ` : ""}${stamp.slice(11, 16)} UTC`;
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
    "Pi restarted because your grants changed.",
    ...(change.added.length ? [`Now available: ${loaded.join(", ") || "no new tools"} (from ${change.added.join(", ")}).`] : []),
    ...(missing.length ? [`Did not load: ${missing.join(", ")}.`] : []),
    ...(gone.length ? [`Removed: ${gone.join(", ")}.`] : []),
  ].join(" ");
};

/** A service item may end in `[conditions]`; its name is what comes before. */
const baseOf = (item: string) => item.replace(/\[.*\]$/s, "");

/** One line for a granted item. `help` is the service notes from GET /_speaker/help/<service>, if any. */
export const grantedLine = (granted: string, catalog: CatalogView, expiresAt?: string | null, help = "") => {
  const item = baseOf(granted);
  const head = `Granted: ${granted}${until(expiresAt)}`;
  if (item.startsWith("site:")) return `${head}. Requests to ${item.slice(5)} now go through.`;
  if (item.startsWith("secret:")) {
    const secret = catalog.secrets?.[item.slice(7)];
    if (!secret) throw new Error(`speaker's catalog does not show ${item} as granted`);
    if (secret.release) return `${head}. Read it with: speaker _speaker/secrets/${item.slice(7)} (keep the value out of files and output).`;
    const [name, value] = Object.entries(secret.environment ?? {})[0] ?? [];
    if (!name || !value) throw new Error(`speaker's catalog gives no variable for ${item}`);
    return `${head}. Run commands as ${name}=${value} <command> (speaker swaps in the real token for ${secret.hosts.join(" and ")}).${secret.git ? ` ${secret.git}` : ""}`;
  }
  if (item.startsWith("folder:")) {
    const [, share, mode] = item.split(":");
    return mode === "rw"
      ? `Granted: folder:${share}, read-write${until(expiresAt)}, at /space/${share}.`
      : `Granted: folder:${share}, read-only${until(expiresAt)}, at /input/${share}.`;
  }
  if (item.startsWith("ssh:")) {
    const commands = catalog.ssh?.find((entry) => entry.item === item)?.commands ?? [];
    return `${head}. Run commands with: ${commands[0] ? bottleSsh(commands[0]) : "(speaker gave no command line)"}`;
  }
  if (needsRestart(item)) {
    const tools = piToolNames(item, catalog).join(", ") || "its tools";
    return `${head}. Its tools (${tools}) load when Pi restarts at your next pause; a message follows.`;
  }
  if (item.startsWith("browser:")) return `${head}. A website the owner signed in to: ${browse(item.slice(8))}.`;
  if (/\.(read|full)$/.test(item)) {
    const service = item.replace(/\.(read|full)$/, "");
    const how = catalog.services?.[service]?.mcp
      ? `It is an MCP server: speaker POST ${service} '{"jsonrpc":"2.0","id":1,"method":"initialize",...}', then tools/list and tools/call.`
      : `Call it with: speaker ${item.endsWith(".full") ? "[METHOD] " : ""}${service}/<path>${item.endsWith(".full") ? " [json-body]" : ""}`;
    return `${head}. ${how}${help ? `\n${help}` : ""}`;
  }
  return `${head}.`;
};

export const deniedLine = (item: string) => `Denied: ${item}.`;

/** Items in a request, as a stable key: the same set asked in any order is the same request. */
export const pendingKey = (want: string[]) => [...new Set(want)].sort().join(" ");

/** What the tool answers when speaker has not decided yet. */
export const filedText = (id: number | string, already = false) =>
  `${already ? "Already waiting for the owner" : "Filed"} as request ${id}. The decision arrives as a \`[speaker]\` message.`;

export const reply = (decision: Decision, catalog: CatalogView, help: Record<string, string> = {}) =>
  [
    ...(decision.granted ?? []).map((item) => grantedLine(item, catalog, decision.expiresAt, help[serviceOf(item)])),
    ...(decision.denied ?? []).map(deniedLine),
  ].join("\n") || "The owner answered but granted and denied nothing.";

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
    if (!request)
      lines.push(`Speaker no longer knows request ${id} for ${want.join(", ")} (it restarted, or the request is over a day old); it will not be decided.`);
    else if (request.status === "expired") lines.push(`The request for ${want.join(", ")} expired undecided.`);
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
  if (ended.length) lines.push(`Ended: ${ended.join(", ")}.`);
  return lines;
};
