// Pure text for request_capability: its description and the reply after the owner decides. No Pi imports, so host tests load it.

/** The part of GET /_speaker/catalog the texts read. */
type State = { state: string; until?: string | null };
export type CatalogView = {
  secrets?: Record<string, { state?: string; hosts: string[]; environment?: Record<string, string>; git?: string; release?: unknown }>;
  services?: Record<string, { mcp?: boolean; read?: State; full?: State; about?: string }>;
  groups?: Record<string, { items: string[]; description?: string }>;
  ssh?: { item: string; commands: string[] }[];
  grants?: { item: string; applying?: boolean; expiresAt?: string | null }[];
  extensions?: Record<string, { tools: string[]; state?: string; description?: string }>;
  mcp?: Record<string, { tools: string[]; state?: string }>;
  browsers?: Record<string, { state?: string; open?: boolean }>;
  requests?: (Decision & { id: string; want: string[] })[];
};
/** The part of POST /_speaker/requests the reply reads. */
export type Decision = { status: string; granted?: string[]; applying?: string[]; denied?: string[]; expiresAt?: string | null };

export const FIXED_GUIDANCE = [
  'Ask the owner with `request_capability` for access not listed under "What you hold". You cannot grant yourself anything.',
  'Ask once, at the start: one call with every item the task needs (from "You can ask for", or `site:<hostname>` for each website the task names), and the shortest duration that covers the whole task. The owner decides them together.',
  "Folder and SSH target names come only from your task or the owner. If a website returns 403, ask for `site:<that hostname>`.",
  "The call does not wait. Keep working on what does not need the items. Do not ask again for items that are waiting or were denied, and never `sleep` to wait.",
  "The decision, and any later change the owner makes to your access, arrives as a message starting `[speaker]` that says what to do next and lists what you hold. Do what it says.",
  "`speaker [-H 'Name: value'] [METHOD] <service>/<path> [body | @file]` calls a service you hold. Write paths as they are; it encodes them. A failure prints one line saying what to do.",
].join("\n");

/** Sent with every model call, so it stays short and fixed (the prompt cache survives grant changes); FIXED_GUIDANCE goes
 * once, in the briefing. The lists come back when `want` is empty. */
export const toolDescription =
  "Ask the owner for access you do not have: a website (site:<hostname>), secret, folder, SSH target, service, or extension. Put every item in one call. An empty `want` lists what you hold, what is waiting, and what you can ask for. Your briefing has the rules.";

/** A logged-in browser site's first command; its refs feed click, fill and type. */
const browse = (site: string) => `speaker POST _speaker/browser/${site} '{"args":["snapshot","-i"]}', then click|fill|type|press <ref>`;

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
          mcp ? `MCP: POST $SPEAKER_URL/${name} (JSON-RPC)` : `speaker ${rw ? "<METHOD> " : ""}${name}/<path>${rw ? " [json-body]" : ""}`,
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
    ...(catalog.ssh ?? []).map(({ item, commands }) => [item, "ssh", commands[0] ?? ""]),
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
          secret.release ? `curl -s $SPEAKER_URL/_speaker/secrets/${name}` : `${variable}=${value} <command> (only for ${secret.hosts.join(", ")})`,
        ],
      ];
    }),
  ];
  const width = Math.max(0, ...rows.map(([name]) => name!.length));
  return [
    "What you hold (call exactly as shown):",
    ...(rows.length ? rows.map(([name, mode, how]) => `${name!.padEnd(width)}  ${mode!.padEnd(6)}  ${how}`) : ["nothing yet"]),
    ...(catalog.requests ?? [])
      .filter((request) => request.status === "pending")
      .map((request) => `Waiting for the owner: ${request.want.join(", ")}. Do not ask for these again.`),
    "Anything else: ask with request_capability, never by calling a service not listed here.",
  ].join("\n");
};

/** What can still be asked for, one line each with what it is for. */
export const askList = (catalog: CatalogView) => {
  const ask = (state?: { state?: string }) => state && state.state !== "granted" && state.state !== "never";
  const rows = [
    ...Object.entries(catalog.services ?? {}).flatMap(([name, { read, full, about }]) => {
      const modes = [ask(read) && ".read", ask(full) && ".full"].filter(Boolean);
      return modes.length ? [[`${name}${modes.join("|")}`, about ?? ""]] : [];
    }),
    ...Object.entries(catalog.groups ?? {}).map(([name, group]) => [
      `group:${name}`,
      `${group.description ? `${group.description}: ` : ""}${group.items.join(", ")}`,
    ]),
    ...Object.entries(catalog.secrets ?? {}).flatMap(([name, secret]) => (ask(secret) ? [[`secret:${name}`, `a token for ${secret.hosts.join(", ")}`]] : [])),
    ...Object.entries(catalog.extensions ?? {}).flatMap(([name, entry]) => (ask(entry) ? [[`ext:${name}`, entry.description ?? ""]] : [])),
    ...Object.entries(catalog.mcp ?? {}).flatMap(([name, entry]) => (ask(entry) ? [[`mcp:${name}`, entry.tools.join(", ")]] : [])),
    ...Object.entries(catalog.browsers ?? {}).flatMap(([name, entry]) => (ask(entry) ? [[`browser:${name}`, "a website the owner signed in to"]] : [])),
    ["site:<hostname>", "a website your task names"],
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
    ...(missing.length ? [`These did not load: ${missing.join(", ")}.`] : []),
    ...(gone.length ? [`Removed, do not use: ${gone.join(", ")}.`] : []),
    "Continue the task.",
  ].join(" ");
};

/** A service item may end in `[conditions]`; its name is what comes before. */
const baseOf = (item: string) => item.replace(/\[.*\]$/s, "");

/** One line for a granted item. `help` is the service notes from GET /_speaker/help/<service>, if any. */
export const grantedLine = (granted: string, catalog: CatalogView, expiresAt?: string | null, help = "") => {
  const item = baseOf(granted);
  const head = `Granted: ${granted}${until(expiresAt)}`;
  if (item.startsWith("site:")) return `${head}. Requests to ${item.slice(5)} now go through. Retry what failed.`;
  if (item.startsWith("secret:")) {
    const secret = catalog.secrets?.[item.slice(7)];
    if (!secret) throw new Error(`speaker's catalog does not show ${item} as granted`);
    if (secret.release) return `${head}. Read it with: curl -s $SPEAKER_URL/_speaker/secrets/${item.slice(7)}. Do not print it or save it to a file.`;
    const [name, value] = Object.entries(secret.environment ?? {})[0] ?? [];
    if (!name || !value) throw new Error(`speaker's catalog gives no variable for ${item}`);
    return (
      `${head}. Put ${name}=${value} in front of the one command that needs it, for example: ${name}=${value} <command>. ` +
      `That value is a stand-in: speaker swaps in the real token when the request leaves, and only for ${secret.hosts.join(" and ")}. ` +
      `Do not print it or save it to a file.${secret.git ? ` ${secret.git}` : ""}`
    );
  }
  if (item.startsWith("folder:")) {
    const [, share, mode] = item.split(":");
    return mode === "rw"
      ? `Granted: folder:${share}, read-write${until(expiresAt)}. Its files are in /space/${share}. You can write there.`
      : `Granted: folder:${share}, read-only${until(expiresAt)}. Its files are in /input/${share}. You cannot write there; put results in /output.`;
  }
  if (item.startsWith("ssh:")) {
    const commands = catalog.ssh?.find((entry) => entry.item === item)?.commands ?? [];
    return `${head}. Run commands like this: ${commands[0] ?? "(speaker gave no command line)"}`;
  }
  if (needsRestart(item)) {
    const tools = piToolNames(item, catalog).join(", ") || "its tools";
    return (
      `${head}. Its tools (${tools}) load the next time you pause; you will get a message when they are available. ` +
      "Keep working on anything that does not need them."
    );
  }
  if (item.startsWith("browser:")) return `${head}. A website the owner signed in to: ${browse(item.slice(8))}.`;
  if (/\.(read|full)$/.test(item)) {
    const service = item.replace(/\.(read|full)$/, "");
    const how = catalog.services?.[service]?.mcp
      ? `It is an MCP server. Send JSON-RPC with POST to $SPEAKER_URL/${service}: first initialize, then tools/list, then tools/call.`
      : `Call it like this: speaker <METHOD> ${service}/<path> [json-body]`;
    return `${head}. ${how}${help ? `\n${help}` : ""}`;
  }
  return `${head}.`;
};

export const deniedLine = (item: string) =>
  `Denied: ${item}. Do not ask for it again in this task. Do the work without it. If you can't, write what you could not do, and why, in /output/NOTES.md.`;

/** Items in a request, as a stable key: the same set asked in any order is the same request. */
export const pendingKey = (want: string[]) => [...new Set(want)].sort().join(" ");

/** What the tool answers when speaker has not decided yet. */
export const filedText = (id: number | string, already = false) =>
  `${already ? "Already pending" : "Filed"} as request ${id}. Not decided yet. Keep working on anything that doesn't need it; you will get a message starting \`[speaker]\` when it is decided. Don't ask again for the same items.`;

export const reply = (decision: Decision, catalog: CatalogView, help: Record<string, string> = {}) =>
  [
    ...(decision.granted ?? []).map((item) => grantedLine(item, catalog, decision.expiresAt, help[serviceOf(item)])),
    ...(decision.denied ?? []).map(deniedLine),
  ].join("\n") || "The owner answered but granted and denied nothing. Work without it.";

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
      lines.push(
        `Speaker no longer knows request ${id} for ${want.join(", ")} (it restarted, or the request is over a day old). Ask again only if you still need it.`,
      );
    else if (request.status === "expired") lines.push(`The owner did not decide on ${want.join(", ")}. Ask again only if you still need it.`);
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
  if (ended.length) lines.push(`Ended: ${ended.join(", ")}. Calls they covered now fail; ask again only if the task still needs them.`);
  return lines;
};
