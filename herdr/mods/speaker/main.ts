// Speaker's approvals in Herdr. Docked copy: a sidebar section (layout block content {mod:"speaker", props:{part:"side"}}, see
// herdr/layouts/main-speaker.json) with the waiting count and one row per bottle agent. Clicking it, "speaker.open" (alt-s) or the palette
// opens the inbox, a floating window (props().overlay): sign-in, Needs attention, Current agents with their grants, Recently finished,
// Connections (shared state "speaker.settings"), New agent. Web deep links use speaker's public URL (from sign-in); the browser UI
// refuses other addresses. The token lives in memory, and on macOS in the Keychain / on Windows in a DPAPI blob under appHome().
// Bind a key: "alt-s": "speaker.open".
import { View, div, svg } from "gpui-kit";
import type { Element as AnyElement, Context as ViewContext } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, Button } from "gpui-base";
import { writeFile } from "fs/promises";
import * as herdr from "herdr";

declare const TextDecoder: new () => { decode(input?: Uint8Array, opts?: { stream?: boolean }): string };

const { appHome, closeOverlay, exec, nextCommand, notify, openOverlay, props, run, setShared, shared, terminals, theme, window } = herdr;
const { checking, setBadge } = herdr as typeof herdr & {
  checking?: () => boolean;
  setBadge?: (v: string | null) => void;
};

type Color = `#${string}`;
type Settings = { url?: string; bottle?: string; machine?: string };
type PendingItem = { item: string; kind?: string; text?: string; warning?: string; risk?: string };
type PendingCard = {
  id: string;
  subject: string;
  type: string;
  template?: string;
  who: { label: string; agent?: string; via?: string; source?: string };
  items: PendingItem[];
  reason?: string;
  duration: string;
  durations: string[];
  createdAt: number;
};
type ActiveGrant = {
  id: string;
  kind: string;
  subject: string;
  item: string;
  expiresAt: string | null;
  grantedMs?: number;
  text?: string;
  warning?: string;
};
type BottleAgent = {
  id: string;
  name: string;
  state: string;
  model: string;
  startedAt: number | string;
  closedAt?: number | string;
  outputDir?: string;
  title?: string;
  summary?: string;
  template?: string;
  speakerAgentId?: string;
  launchGrants?: string[];
  pendingRequests: { id: string }[];
};
type BottleTemplate = { id: string; label: string; model?: string; extensions?: string[] };
type BottleModel = { id: string; alias?: string; label: string; up: boolean };
type LocalModelState = {
  up: boolean;
  active?: string;
  busy?: boolean;
  holders: { id: string; name: string; model: string }[];
  lockReason?: string;
  models: { id: string; label: string; status: string }[];
};
type GridEntry = { item: string; kind?: string; expiresAt?: string | null; text?: string; warning?: string };

const settings = () => shared("speaker.settings") as Settings | undefined;
const dismissedIds = () => new Set((shared("speaker.dismissedFailures") as string[] | undefined) ?? []);
const shortModel = (id?: string) => (id ? (id.split("/").pop() ?? id) : "");
const endpointOf = (id: string) => (id.includes("/") ? id.split("/")[0]! : "other");
let token: string | undefined; // the owner API bearer token; gone when the speaker URL changes or speaker answers 401 (kept in the OS vault, see below)
let publicUrl: string | undefined; // speaker's PUBLIC_URL, from the same sign-in

// Debug log: the last 300 calls (no password, token or body), rewritten to ~/.config/herdr-app/speaker.log.
const lines: string[] = [];
let writing = Promise.resolve();
const log = (line: string) => {
  lines.push(`${new Date().toISOString()} ${line}`);
  lines.splice(0, lines.length - 300);
  const text = `${lines.join("\n")}\n`;
  writing = writing.then(() => writeFile(`${appHome()}/speaker.log`, text)).catch((error) => console.log(`speaker.log: ${error.message}`));
};

// OS-protected token storage: macOS Keychain, Windows DPAPI (user-scoped blob in appHome()); elsewhere memory only.
// The secret is "<speaker url> <public url> <token>", so a token never goes to another URL. The token travels on argv (security has no stdin form).
const secretFile = () => `${appHome()}\\speaker.token`;
const ps = (script: string) => exec("powershell.exe", ["-NoProfile", "-Command", script]);
const vaults = {
  macos: {
    load: (url: string) => exec("security", ["find-generic-password", "-s", "speaker-herdr", "-a", url, "-w"]),
    save: (url: string, secret: string) => exec("security", ["add-generic-password", "-U", "-s", "speaker-herdr", "-a", url, "-w", secret]),
    clear: (url: string) => exec("security", ["delete-generic-password", "-s", "speaker-herdr", "-a", url]),
  },
  windows: {
    load: () => ps(`(New-Object PSCredential 'x', (ConvertTo-SecureString (Get-Content '${secretFile()}'))).GetNetworkCredential().Password`),
    save: (_url: string, secret: string) =>
      ps(`ConvertTo-SecureString '${secret}' -AsPlainText -Force | ConvertFrom-SecureString | Set-Content '${secretFile()}'`),
    clear: () => ps(`Remove-Item -Force '${secretFile()}'`),
  },
};
const vault = async (op: "load" | "save" | "clear", url?: string, secret?: string) => {
  const store = vaults[window()?.platform as keyof typeof vaults];
  if (!store || checking?.() || !url) return;
  try {
    const r = await store[op](url, secret ?? "");
    return r.code === 0 ? r.stdout.trim() : undefined;
  } catch {
    log(`token ${op} failed`); // the error text may quote argv, so it is not logged
  }
};
async function loadToken() {
  const url = settings()?.url;
  if (token || !url) return;
  const [at, pub, saved] = ((await vault("load", url)) ?? "").split(" ");
  if (at === url && saved) [publicUrl, token] = [pub, saved];
}
const forget = () => {
  void vault("clear", settings()?.url);
  token = publicUrl = undefined;
};

async function api<T = unknown>(path: string, body?: unknown): Promise<T> {
  const url = `${settings()!.url}/admin/api${path}`;
  const what = `speaker ${body ? "POST" : "GET"} ${url} ->`;
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).catch((error: Error) => {
    log(`${what} ${error.message}`);
    throw error;
  });
  log(`${what} ${response.status}${token ? "" : " (no token)"}`);
  if (response.status === 401 && token) {
    forget();
    throw new Error("signed out; sign in again");
  }
  if (!response.ok) {
    // speaker's errors are JSON; its sign-in rate limit (429) answers plain text
    const text = (await response.text()).trim();
    let message = text;
    try {
      message = (JSON.parse(text) as { message?: string }).message ?? text;
    } catch {}
    log(`  ${message}`);
    throw new Error(message || `speaker answered ${response.status}`);
  }
  return (response.status === 204 ? null : response.json()) as Promise<T>;
}
// Runs a program; a failure throws its stderr (or stdout) so the inbox shows it.
// bottle runs on the machine named in Settings (a Herdr machine from `hc machine ls`), or here when it is empty.
const machine = () => settings()?.machine || undefined;
const onMachine = () => (machine() ? ["--on", machine()!] : []); // for hc run
const must = async (command: string, args: string[], on?: string) => {
  const what = `run ${command} ${args.slice(0, 4).join(" ")}${on ? ` on ${on}` : ""} ->`;
  const r = await exec(command, args, { on }).catch((error: Error) => {
    log(`${what} ${error.message}`);
    throw error;
  });
  log(`${what} exit ${r.code}${r.code ? `: ${(r.stderr || r.stdout).trim().split("\n")[0]}` : ""}`);
  if (r.code !== 0) throw new Error(r.stderr.trim() || r.stdout.trim() || `${command} exited ${r.code}`);
  return r;
};
// A window with a key: opening it again replaces the open one in place.
const openInbox = (extra: Record<string, unknown>) => openOverlay({ mod: "speaker", kind: "window", key: "speaker", width: 520, height: 640, props: extra });
const closed = ["closing", "archived", "failed-archive"]; // bottle agents that are over
const span = (ms: number) =>
  ms < 60_000
    ? "<1m"
    : ms < 3_600_000
      ? `${Math.floor(ms / 60_000)}m`
      : ms < 48 * 3_600_000
        ? `${Math.floor(ms / 3_600_000)}h`
        : `${Math.floor(ms / 86_400_000)}d`;
const since = (when: number | string) => span(Date.now() - (typeof when === "string" ? Date.parse(when) : when)); // epoch ms or ISO
const ago = (when: number | string) => `${since(when)} ago`;
const left = (iso: string | null) => (iso ? `${span(Math.max(0, Date.parse(iso) - Date.now()))} left` : "until revoked");
const plain = (text: string) =>
  text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#*`]/g, "")
    .replace(/\s+/g, " ")
    .trim(); // one line of Markdown, as text
// bottle run -d can outlast exec's 30 s limit, so it runs in a bottle-space terminal (removed on success; on failure it waits for Enter).
const startScript = 'bottle "$@" || { echo; echo "bottle run failed; press Enter to close"; read -r _; }';

const kindOrder = ["ssh", "secret", "browser", "folder", "service", "mcp", "ext", "site", "host"] as const;
const kindLabel = (k: string) => (k === "site" ? "web" : k);
const baseOf = (item: string) => item.replace(/\[.*\]$/s, "");
const kindOfItem = (item: string) => {
  const m = /^(site|secret|ssh|folder|mcp|ext|group|host|browser):/.exec(baseOf(item));
  return m ? m[1] : "service";
};
const isRo = (item: string, kind: string) => {
  const base = baseOf(item);
  return kind === "service" ? base.endsWith(".read") : kind === "folder" ? !base.endsWith(":rw") : false;
};
const shortParts = (item: string, kind: string) => {
  const base = baseOf(item);
  const cond = item.length > base.length;
  if (kind === "service") {
    const id = base.replace(/\.(read|full)$/, "");
    const i = id.indexOf(":");
    return { lbl: i < 0 ? id : id.slice(0, i), sc: i < 0 ? "" : `/${id.slice(i + 1)}`, cond };
  }
  if (kind === "site") return { lbl: base.slice(5).replace(/^\*\./, ""), sc: "", cond: false };
  if (kind === "folder") return { lbl: base.slice(7).replace(/:rw$/, ""), sc: "", cond: false };
  return { lbl: base.slice(base.indexOf(":") + 1), sc: "", cond: false };
};
const sharedLeft = (grants: ActiveGrant[]) =>
  grants.length && grants.every((g) => g.expiresAt === grants[0].expiresAt) ? left(grants[0].expiresAt) : undefined;
const toggle = (set: Set<string>, key: string, cx: ViewContext) => {
  set[set.has(key) ? "delete" : "add"](key);
  cx.notify();
};

export default class Speaker extends View {
  inbox: boolean;
  pending: PendingCard[];
  grants: ActiveGrant[];
  agents: BottleAgent[];
  finished: BottleAgent[];
  archives: string;
  templates: BottleTemplate[];
  models: BottleModel[];
  localModel: LocalModelState | undefined;
  switchingModel: string | undefined;
  highlight: Set<string>;
  chosen: Record<string, string>;
  seen: Set<string>;
  shown: Set<string>;
  openWeb: Set<string>;
  wasActive: boolean;
  view: string | undefined;
  h: ReturnType<ViewContext["focus_handle"]>;
  password: ReturnType<typeof InputState.new>;
  urlInput: ReturnType<typeof InputState.new>;
  bottleInput: ReturnType<typeof InputState.new>;
  machineInput: ReturnType<typeof InputState.new>;
  prompt: ReturnType<typeof TextareaState.new>;
  folders: ReturnType<typeof InputState.new>;
  sse: { aborted: boolean; abort(): void } | undefined;
  error: string | undefined;
  note: string | undefined;
  startNote: string | undefined;
  speakerAt: number | undefined;
  speakerErr: string | undefined;
  bottleAt: number | undefined;
  bottleErr: string | undefined;
  bottleIdle: boolean;
  signingIn: boolean;
  revealed: boolean;
  launching: boolean;
  top: PendingCard | undefined;
  tpl: string | undefined;
  endpoint: string | undefined;
  model: string | undefined;
  menu: string | undefined;
  confirm: string | undefined;
  badge: number | undefined;

  init(_props: unknown, cx: ViewContext) {
    this.inbox = Boolean(props()?.overlay); // any overlay copy (the window, mod.open) is the inbox; the docked copy is the sidebar section
    log(`${this.inbox ? "inbox" : "side"} start: speaker ${settings()?.url}, bottle ${settings()?.bottle}, machine ${machine()}`);
    this.pending = [];
    this.grants = [];
    this.agents = []; // bottle's open agents
    this.finished = []; // its last few closed ones
    this.templates = [];
    this.models = [];
    this.highlight = new Set(); // request ids whose cards are marked (from an agent's "waiting for approval")
    this.chosen = {}; // request id -> duration
    this.seen = new Set();
    this.shown = new Set(settings()?.url ? [] : ["conn"]); // open disclosures
    this.openWeb = new Set(); // expanded +N web lists
    this.wasActive = true;
    if (this.inbox) {
      this.view = props().view;
      this.h = cx.focus_handle();
      setShared("speaker.inbox", true); // the docked copy stops polling while the inbox does
      const field = (placeholder: string, value = "") => InputState.new({ placeholder, value });
      this.password = InputState.new({ placeholder: "Owner password" });
      this.password.set_masked(true);
      this.password.on("submit", (_e, cx) => this.signIn(cx));
      this.urlInput = field("https://speaker.example.com", settings()?.url);
      this.bottleInput = field("http://127.0.0.1:7001 (optional)", settings()?.bottle);
      this.machineInput = field("nuc10i5 (from hc machine ls; empty = local)", settings()?.machine);
      for (const input of [this.urlInput, this.bottleInput, this.machineInput]) input.on("submit", (_e, cx) => this.save(cx));
      this.prompt = TextareaState.new({ placeholder: "Optional task for the agent", rows: 3 });
      this.folders = field("docs, proj:rw");
      this.loadTemplates(cx);
    } else {
      setShared("speaker.inbox", false); // clears a flag left by a closed Herdr
      cx.spawn(async () => {
        for (;;) openInbox((await nextCommand()) === "new" ? { view: "new" } : {});
      });
    }
    cx.spawn(async (cx) => {
      await loadToken();
      if (this.inbox) (!settings()?.url ? this.urlInput : token ? this.h : this.password).focus();
      this.act(cx, async () => {});
      this.watchEvents(cx);
    });
    cx.timer.every(30_000, (cx) => this.refresh(cx));
  }

  // Only the docked copy when Herdr is showing and no inbox is open, or the inbox itself, asks speaker and bottle.
  active() {
    return this.inbox || ((window() as { visible?: boolean } | undefined)?.visible && !shared("speaker.inbox"));
  }

  refresh(cx: ViewContext) {
    if (this.active()) this.act(cx, async () => {});
  }

  // Subscribes to speaker's SSE stream (/admin/api/events) so approvals and toasts arrive immediately.
  watchEvents(cx: ViewContext) {
    this.sse?.abort();
    if (!token || !settings()?.url) return;
    // Herdr's runtime has no AbortController: a stop flag that the read loop checks.
    const ac = {
      aborted: false,
      abort() {
        this.aborted = true;
      },
    };
    this.sse = ac;
    cx.spawn(async (cx) => {
      try {
        const response = (await fetch(`${settings()!.url}/admin/api/events`, {
          headers: { authorization: `Bearer ${token}` },
        })) as unknown as {
          ok: boolean;
          status: number;
          body?: { getReader(): { read(): Promise<{ value?: Uint8Array; done: boolean }> } };
        };
        if (response.status === 401) {
          forget();
          cx.notify();
          return;
        }
        if (!response.ok || !response.body) throw new Error(`events answered ${response.status}`);
        const reader = response.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        let first = true;
        for (;;) {
          const { value, done } = await reader.read();
          if (done || ac.aborted) break;
          buf += dec.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() ?? "";
          if (frames.some((f) => f.includes("event: change"))) {
            if (first) {
              first = false;
              continue;
            }
            this.refresh(cx);
          }
        }
      } catch (error) {
        if (ac.aborted) return;
        log(`speaker SSE -> ${(error as Error).message}`);
      }
      if (!ac.aborted && token) cx.timer.after(5_000, (cx) => this.watchEvents(cx));
    });
  }

  // Runs an action, then reloads speaker and bottle independently (a failure keeps that side's last data, shown stale).
  act(cx: ViewContext, action: (cx: ViewContext) => Promise<unknown>) {
    cx.spawn(async (cx) => {
      try {
        await action(cx);
        this.error = undefined;
      } catch (error) {
        this.error = (error as Error).message;
      }
      await Promise.all([this.loadSpeaker(), this.loadAgents()]);
      if (!this.inbox)
        for (const r of this.pending.filter((r) => !this.seen.has(r.id))) {
          this.seen.add(r.id);
          notify({
            title: `${r.who.label} asks for access`,
            body: r.items.map((i) => i.item).join(", "),
            level: "warning",
            action: { name: "speaker.open" },
          });
        }
      cx.notify();
    });
  }

  async loadSpeaker() {
    if (!token || !settings()?.url) return;
    try {
      this.pending = (await api<{ pending: PendingCard[] }>("/pending")).pending;
      if (this.inbox) this.grants = (await api<{ grants: ActiveGrant[] }>("/active")).grants;
      [this.speakerAt, this.speakerErr] = [Date.now(), undefined];
    } catch (error) {
      this.speakerErr = (error as Error).message;
    }
  }

  async loadAgents() {
    // A local bottle needs no URL; one on another machine without a URL is asked through its own CLI there.
    const bottle = settings()?.bottle || (machine() ? "bottle ls --json" : "http://127.0.0.1:7001");
    let answered = false;
    try {
      let state: { agents: BottleAgent[]; finished: BottleAgent[]; archives: string; hasModelSwitcher?: boolean };
      if (bottle.startsWith("http")) {
        const response = await fetch(`${bottle}/api/state`);
        answered = true;
        log(`bottle ${bottle} -> ${response.status}`);
        if (!response.ok) throw new Error(`bottle answered ${response.status}`);
        state = (await response.json()) as typeof state;
      } else state = JSON.parse((await must("bottle", ["ls", "--json"], machine())).stdout);
      this.agents = state.agents.filter((a) => !closed.includes(a.state));
      this.finished = state.finished;
      this.archives = state.archives;
      if (this.inbox && state.hasModelSwitcher) {
        try {
          if (bottle.startsWith("http")) {
            const res = await fetch(`${bottle}/api/local-model`);
            this.localModel = res.ok ? ((await res.json()) as LocalModelState) : undefined;
          } else this.localModel = JSON.parse((await must("bottle", ["model", "--json"], machine())).stdout) as LocalModelState;
        } catch {
          this.localModel = undefined;
        }
      } else if (!state.hasModelSwitcher) this.localModel = undefined;
      [this.bottleAt, this.bottleErr, this.bottleIdle] = [Date.now(), undefined, false];
    } catch (error) {
      const message = (error as Error).message;
      log(`bottle ${bottle} -> ${message}`);
      // Idle is normal (bottle stops itself): the default local URL refusing the connection, or bottle's own CLI saying "it is not running".
      this.bottleIdle = bottle.startsWith("http") ? !answered && !settings()?.bottle : message.includes("it is not running");
      if (this.bottleIdle) {
        this.agents = [];
        this.bottleErr = undefined;
        return;
      }
      // A set URL wins over the machine, so say how to get back to the machine's own command.
      this.bottleErr = bottle.startsWith("http") && machine() ? `${message} (clear Bottle URL to ask through ${machine()})` : message;
    }
  }

  loadTemplates(cx: ViewContext) {
    this.startNote = undefined;
    cx.spawn(async (cx) => {
      try {
        ({ templates: this.templates, models: this.models } = JSON.parse((await must("bottle", ["templates", "--json"], machine())).stdout));
      } catch (error) {
        this.startNote = `bottle templates: ${(error as Error).message}`;
      }
      cx.notify();
    });
  }

  signIn(cx: ViewContext) {
    if (this.signingIn || !this.password.value()) return;
    this.signingIn = true;
    cx.notify();
    this.act(cx, async (cx) => {
      try {
        ({ token, publicUrl } = await api<{ token: string; publicUrl: string }>("/signin", {
          password: this.password.value(),
        }));
        void vault("save", settings()!.url, `${settings()!.url} ${publicUrl} ${token}`);
        this.password.set_value("");
        this.reveal(false); // act re-renders afterwards
        this.h.focus();
        this.watchEvents(cx);
      } finally {
        this.signingIn = false;
      }
    });
  }

  reveal(on: boolean) {
    this.revealed = on;
    this.password.set_masked(!on);
  }

  save(cx: ViewContext) {
    this.act(cx, async (cx) => {
      const clean = (input: ReturnType<typeof InputState.new>) => input.value().trim().replace(/\/$/, "");
      const next = { url: clean(this.urlInput), bottle: clean(this.bottleInput), machine: clean(this.machineInput) };
      if (!next.url) throw new Error("Speaker URL is required");
      if (next.url !== settings()?.url) {
        this.sse?.abort();
        forget(); // before the new URL is saved: it clears the old URL's stored token
        this.pending = [];
        this.grants = [];
        this.speakerAt = this.speakerErr = undefined;
      }
      if (next.bottle !== settings()?.bottle || next.machine !== settings()?.machine) {
        this.agents = [];
        this.finished = [];
        this.localModel = undefined;
        this.bottleAt = this.bottleErr = undefined;
      }
      setShared("speaker.settings", next);
      this.loadTemplates(cx);
    });
  }

  switchLocalModel(cx: ViewContext, model: string) {
    if (this.switchingModel) return;
    this.switchingModel = model;
    cx.notify();
    this.act(cx, async (cx) => {
      try {
        const bottle = settings()?.bottle || (machine() ? "bottle" : "http://127.0.0.1:7001");
        if (bottle.startsWith("http")) {
          const res = await fetch(`${bottle}/api/local-model`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model }),
          });
          if (!res.ok) {
            const body = (await res.json().catch(() => ({}))) as { message?: string };
            throw new Error(body.message || `bottle answered ${res.status}`);
          }
          this.localModel = (await res.json()) as LocalModelState;
        } else {
          this.localModel = JSON.parse((await must("bottle", ["model", model, "--json"], machine())).stdout) as LocalModelState;
        }
        this.loadTemplates(cx);
      } finally {
        this.switchingModel = undefined;
      }
    });
  }

  // Focuses the agent's terminal (named like bottle's CLI does), starting it first if needed.
  openAgent(cx: ViewContext, id: string) {
    this.act(cx, async () => {
      const find = () => terminals().find((t) => t.name === `pi-${id}`);
      if (!find()) {
        await must("hc", [
          "run",
          ...onMachine(),
          "--bg",
          "--no-parent",
          "--name",
          `pi-${id}`,
          "--label",
          "herdr.space=bottle",
          "--label",
          `herdr.tab=${id}`,
          "--",
          "bottle",
          "attach",
          id,
        ]);
        for (let i = 0; i < 10 && !find(); i++) await exec("sleep", ["0.3"], { on: machine() }); // Windows has no sleep; the bottle machine does
      }
      if (!find()) throw new Error(`terminal pi-${id} did not appear`);
      run("pane.focus", { terminal: find().address });
      closeOverlay(props().overlay);
    });
  }

  // bottle names each archive by its folder under `archives`, the archive root as the bottle machine sees it.
  openArchive(a: BottleAgent) {
    const folder = `${this.archives}/${a.outputDir}`;
    if (machine()) run("space.new", { machine: machine(), folder, name: a.name });
    else run("tab.new", { folder, name: a.name });
    closeOverlay(props().overlay);
  }

  start(cx: ViewContext, template: string, model: string) {
    if (this.launching) return;
    this.launching = true;
    cx.notify();
    this.act(cx, async () => {
      try {
        const name = `start-${template}`;
        const prompt = this.prompt.value().trim();
        const folders = this.folders
          .value()
          .split(",")
          .map((f) => f.trim())
          .filter(Boolean)
          .flatMap((f) => ["-f", f]);
        await must("hc", [
          "run",
          ...onMachine(),
          "--bg",
          "--rm",
          "--no-parent",
          "--name",
          name,
          "--label",
          "herdr.space=bottle",
          "--label",
          `herdr.tab=${name}`,
          "--",
          "sh",
          "-c",
          startScript,
          "sh",
          "run",
          "-d",
          "-t",
          template,
          "-m",
          model,
          ...folders,
          ...(prompt ? ["--", prompt] : []),
        ]);
        this.prompt.set_value("");
        this.folders.set_value("");
        this.view = undefined;
        this.note = `Launch accepted: ${template} on ${model}; tab ${name} in the bottle space shows progress.`;
      } finally {
        this.launching = false;
      }
    });
  }

  decide(cx: ViewContext, r: PendingCard, verb: "approve" | "deny") {
    this.act(cx, () => api(`/requests/${r.id}/${verb}`, verb === "approve" ? { duration: this.chosen[r.id] ?? r.duration } : {}));
  }

  // a approves and d denies the top card, n opens New agent, Esc steps back or closes. Letters only count while no text field has the keyboard.
  key(e: { key: string; keystroke: string }, cx: ViewContext) {
    if (e.key === "escape") {
      if (this.view) {
        this.view = undefined;
        cx.notify();
      } else closeOverlay(props().overlay);
      return;
    }
    if (this.view || !this.h.is_focused() || e.keystroke !== e.key) return;
    if (e.key === "n") {
      this.view = "new";
      cx.notify();
    } else if (this.top && e.key === "a") this.decide(cx, this.top, "approve");
    else if (this.top && e.key === "d") this.decide(cx, this.top, "deny");
  }

  // The template's name; the short id tells open agents with equal names apart.
  nameOf(a: BottleAgent) {
    return this.agents.filter((x) => x.name === a.name).length > 1 ? `${a.name} (${a.id.slice(0, 6)})` : a.name;
  }

  // "wants <first item> · 4m" while a request waits, else the state and the agent's age (bottle reports no last-activity time).
  status(a: BottleAgent) {
    const req = this.pending.find((r) => a.pendingRequests.some((p) => p.id === r.id));
    return a.pendingRequests.length
      ? `wants ${req?.items[0]?.item ?? "approval"}${req ? ` · ${since(req.createdAt)}` : ""}`
      : `${a.state} · ${since(a.startedAt)}`;
  }

  render(cx: ViewContext) {
    const t = theme() as Record<string, Color>;
    const ready = Boolean(settings()?.url);
    if (!this.inbox) return this.side(t, cx, ready);
    const button = (id: string, label: string, primary: boolean, onClick?: (_e: unknown, cx: ViewContext) => void, hint?: string | false) =>
      Button.new(id)
        .flex()
        .items_center()
        .gap(6)
        .h(28)
        .px(12)
        .rounded(7)
        .border_1()
        .border_color(primary ? t.solid : t.input)
        .bg(primary ? t.solid : t.raised)
        .text_color(primary ? t.solid_foreground : t.foreground)
        .text_size(12)
        .child(label)
        .when(Boolean(hint), (el) =>
          el.child(
            div()
              .opacity(0.55)
              .child(hint as string),
          ),
        )
        .disabled(!onClick)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .when(Boolean(onClick), (el) =>
          el
            .cursor_pointer()
            .hover((s) => s.opacity(0.88))
            .on_click(onClick!),
        )
        .when(!onClick, (el) => el.opacity(0.45));
    const web = (anchor: string) => (publicUrl ? (_e: unknown, cx: ViewContext) => cx.open_url(`${publicUrl!.replace(/\/$/, "")}/admin${anchor}`) : undefined);
    const heading = (text: string | AnyElement) => div().pt(12).pb(2).text_size(11.5).font_medium().text_color(t.dim).child(text);
    const note = (text: string, color = t.dim) => div().text_size(11.5).text_color(color).child(text);
    const field = (state: ReturnType<typeof InputState.new>) => Input.new(state).h(34).px(10).rounded(8).border_1().border_color(t.input).bg(t.background);
    const labeled = (label: string, input: AnyElement) => v_flex().gap(4).child(note(label, t.muted)).child(input);
    const withButton = (state: ReturnType<typeof InputState.new>, ...btns: AnyElement[]) =>
      h_flex()
        .gap(8)
        .items_center()
        .child(div().flex_1().child(field(state)))
        .children(btns);
    // A row of choices, [value, label, usable?]; the chosen one is lit.
    const chips = (id: string, items: [string, string, boolean?][], current: string | undefined, pick: (v: string, cx: ViewContext) => void) =>
      h_flex()
        .gap(5)
        .flex_wrap()
        .children(
          items.map(([value, label, usable = true]) => {
            const on = current === value;
            return div()
              .id(`${id}-${value}`)
              .px(8)
              .py(3)
              .rounded(6)
              .border_1()
              .border_color(on ? t.accent : t.border)
              .text_size(11.5)
              .bg(on ? t.selected : t.surface)
              .text_color(on ? t.foreground : t.muted)
              .when(usable, (el) =>
                el
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => pick(value, cx)),
              )
              .opacity(usable ? 1 : 0.45)
              .child(label);
          }),
        );
    const disclosure = (key: string, title: string, body: () => AnyElement) => {
      const on = this.shown.has(key);
      return v_flex()
        .gap(6)
        .child(
          heading(
            h_flex()
              .gap(4)
              .items_center()
              .child(svg(`mods/workspace-chrome/chevron-${on ? "down" : "right"}.svg`).size(11))
              .child(title),
          )
            .id(`disc-${key}`)
            .cursor_pointer()
            .on_click((_e, cx) => toggle(this.shown, key, cx)),
        )
        .when(on, (el) => el.child(body()));
    };
    const trouble = (name: string, err: string | undefined, at: number | undefined) =>
      err && note(`${name} unreachable${at ? `, stale (${ago(at)})` : ""}: ${err}`, t.blocked);
    const nameOf = (a: BottleAgent) => this.nameOf(a);
    const tplBadge = (tplId: string) =>
      div()
        .px(6)
        .h(18)
        .flex()
        .items_center()
        .rounded(5)
        .border_1()
        .border_color(t.border)
        .bg(t.background)
        .text_size(11)
        .font_medium()
        .text_color(t.muted)
        .child(tplId);
    const tokEl = (entry: GridEntry, kind: string) => {
      const ro = isRo(entry.item, kind);
      const { lbl, sc, cond } = shortParts(entry.item, kind);
      const tip = [entry.item, entry.expiresAt !== undefined && left(entry.expiresAt), entry.text, entry.warning].filter(Boolean).join(" · ");
      return h_flex()
        .items_center()
        .px(2)
        .tooltip(tip)
        .child(
          div()
            .text_color(ro ? t.muted : t.foreground)
            .child(lbl),
        )
        .when(Boolean(sc), (el) => el.child(div().text_color(t.muted).child(sc)))
        .when(cond, (el) => el.child(div().text_size(11).text_color(t.dim).child(" [scoped]")))
        .when(ro, (el) => el.child(svg("mods/speaker/pencil-off.svg").size(12).ml(3).text_color(t.dim)));
    };
    const kindGrid = (key: string, entries: GridEntry[], ask = false) => {
      const byKind = new Map<string, GridEntry[]>();
      for (const e of entries) {
        const k = e.kind ?? kindOfItem(e.item);
        byKind.set(k, [...(byKind.get(k) ?? []), e]);
      }
      const cells: { span: boolean; el: AnyElement }[] = [];
      for (const k of kindOrder) {
        const list = byKind.get(k) ?? [];
        if (!list.length) continue;
        const span = k === "site" || (k === "service" && list.length > 1);
        const collapsible = k === "site" && list.length > 4;
        const expanded = collapsible && this.openWeb.has(key);
        const shown = collapsible && !expanded ? list.slice(0, 4) : list;
        const extra = list.length - shown.length;
        const vals = h_flex()
          .flex_1()
          .min_w(0)
          .flex_wrap()
          .items_center()
          .gap(2)
          .children(shown.flatMap((e, idx) => [...(idx ? [div().text_color(t.dim).mr(3).child(",")] : []), tokEl(e, k)]))
          .when(collapsible, (el) =>
            el.child(
              div()
                .id(`more-${key}`)
                .ml(4)
                .px(4)
                .rounded(4)
                .text_size(11.5)
                .text_color(t.muted)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => toggle(this.openWeb, key, cx))
                .child(expanded ? "less" : `+${extra}`),
            ),
          );
        const cell = h_flex()
          .flex_1()
          .min_w(0)
          .items_baseline()
          .gap(6)
          .child(div().w(48).flex_none().text_size(11.5).font_medium().text_color(t.muted).child(kindLabel(k)))
          .child(vals);
        cells.push({ span, el: cell });
      }
      if (!cells.length) return undefined;
      const rows: AnyElement[] = [];
      let pair: AnyElement[] = [];
      for (const c of cells) {
        if (c.span) {
          if (pair.length) {
            rows.push(h_flex().gap(14).items_baseline().children(pair));
            pair = [];
          }
          rows.push(c.el);
        } else {
          pair.push(c.el);
          if (pair.length === 2) {
            rows.push(h_flex().gap(14).items_baseline().children(pair));
            pair = [];
          }
        }
      }
      if (pair.length)
        rows.push(
          h_flex()
            .gap(14)
            .items_baseline()
            .children([...pair, div().flex_1()]),
        );
      const grid = v_flex().flex_1().min_w(0).gap(2).children(rows);
      return ask ? h_flex().gap(6).items_start().child(div().text_size(12).font_semibold().text_color(t.done).child("+")).child(grid) : grid;
    };
    const card = (r: PendingCard, first: boolean) => {
      const ag = this.agents.find((a) => a.speakerAgentId === r.subject);
      const tplId = r.template || ag?.template;
      const grid = kindGrid(`req-${r.id}`, r.items, true);
      const alerts = r.items.filter((i) => i.warning || i.risk);
      return v_flex()
        .gap(6)
        .p(11)
        .rounded(9)
        .border_1()
        .border_color(this.highlight.has(r.id) ? t.accent : t.border)
        .bg(t.surface)
        .child(
          h_flex()
            .justify_between()
            .items_center()
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .min_w(0)
                .child(div().truncate().font_semibold().child(r.who.label))
                .when(Boolean(tplId), (el) => el.child(tplBadge(tplId!))),
            )
            .child(div().text_color(t.dim).text_size(11.5).flex_none().child(ago(r.createdAt))),
        )
        .child(note([r.who.agent, r.who.via && `via ${r.who.via}`, `from ${r.who.source || "unknown address"}`].filter(Boolean).join(" · ")))
        .when(Boolean(grid), (el) => el.child(grid!))
        .children(alerts.map((i) => note(`${i.item}: ${[i.risk, i.warning].filter(Boolean).join(" · ")}`, t.blocked)))
        .when(r.type === "agent", (el) =>
          el.child(
            div()
              .text_color(r.reason ? t.muted : t.dim)
              .child(r.reason ? `“${r.reason}”` : "No reason given"),
          ),
        )
        .when(r.durations.length > 1, (el) =>
          el.child(
            chips(
              `d-${r.id}`,
              r.durations.map((d) => [d, d]),
              this.chosen[r.id] ?? r.duration,
              (d, cx) => {
                this.chosen[r.id] = d;
                cx.notify();
              },
            ),
          ),
        )
        .child(
          h_flex()
            .gap(8)
            .pt(2)
            .child(button(`a-${r.id}`, `Approve · ${this.chosen[r.id] ?? r.duration}`, true, (_e, cx) => this.decide(cx, r, "approve"), first && "a"))
            .child(button(`n-${r.id}`, "Deny", false, (_e, cx) => this.decide(cx, r, "deny"), first && "d"))
            .child(button(`b-${r.id}`, "Items…", false, web(`#request-${r.id}`))),
        );
    };
    const grantsOf = (subject?: string) => (subject ? this.grants.filter((g) => g.subject === subject) : []);
    const agent = (a: BottleAgent) => {
      const waits = a.pendingRequests.length > 0;
      const mine = grantsOf(a.speakerAgentId);
      const line = plain(a.title ?? a.summary ?? "");
      const common = sharedLeft(mine);
      const metaStatus = [this.status(a), !waits && common].filter(Boolean).join(" · ");
      const grid = kindGrid(`ag-${a.id}`, mine);
      return v_flex()
        .gap(4)
        .py(7)
        .border_b(1)
        .border_color(t.border)
        .child(
          h_flex()
            .gap(8)
            .items_center()
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .gap(6)
                .items_center()
                .child(div().truncate().font_semibold().child(nameOf(a)))
                .when(Boolean(a.template), (el) => el.child(tplBadge(a.template!))),
            )
            .child(
              div()
                .id(`state-${a.id}`)
                .flex_none()
                .text_size(12)
                .text_color(waits ? t.blocked : t.muted)
                .cursor_pointer()
                .on_click((_e, cx) => {
                  this.highlight = new Set(a.pendingRequests.map((p) => p.id));
                  cx.notify();
                })
                .child(metaStatus),
            )
            .child(button(`join-${a.id}`, "Join", false, (_e, cx) => this.openAgent(cx, a.id)))
            .child(
              button(`more-${a.id}`, "...", false, (_e, cx) => {
                this.menu = this.menu === a.id ? undefined : a.id;
                this.confirm = undefined;
                cx.notify();
              }),
            ),
        )
        .when(Boolean(line), (el) => el.child(div().truncate().text_size(12).text_color(t.muted).child(line.slice(0, 120))))
        .when(Boolean(grid), (el) => el.child(grid!))
        .when(this.menu === a.id, (el) =>
          el.child(
            v_flex()
              .gap(4)
              .p(8)
              .rounded(7)
              .bg(t.surface)
              .child(
                h_flex()
                  .gap(6)
                  .flex_wrap()
                  .child(
                    this.confirm === a.id
                      ? h_flex()
                          .gap(4)
                          .child(
                            button(`stop-${a.id}`, "Close and archive", false, (_e, cx) => {
                              this.confirm = this.menu = undefined;
                              this.act(cx, () => must("bottle", ["stop", a.id], machine()));
                            }),
                          )
                          .child(
                            button(`keep-${a.id}`, "Keep", false, (_e, cx) => {
                              this.confirm = undefined;
                              cx.notify();
                            }),
                          )
                      : button(`ask-${a.id}`, "Stop and archive", false, (_e, cx) => {
                          this.confirm = a.id;
                          cx.notify();
                        }),
                  )
                  .when(Boolean(a.speakerAgentId), (el) =>
                    el
                      .child(button(`web-${a.id}`, "Open in web", false, web(`#agent-${a.speakerAgentId}`)))
                      .when(mine.length > 0, (el) => el.child(button(`ra-${a.id}`, "Revoke all (web)", false, web(`#agent-${a.speakerAgentId}`)))),
                  ),
              )
              .child(note(`${a.model.split("/").pop()} · started ${ago(a.startedAt)}`))
              .when(Boolean(a.launchGrants?.length), (el) => el.child(note(`given at launch: ${a.launchGrants!.join(", ")}`))),
          ),
        );
    };
    const dismissed = dismissedIds();
    const dismissFailure = (id: string, cx: ViewContext) => {
      setShared("speaker.dismissedFailures", [...dismissedIds(), id].slice(-50));
      cx.notify();
    };
    const failures = this.finished.filter((a) => a.state === "failed-archive" && !dismissed.has(a.id));
    const failureRow = (a: BottleAgent) =>
      h_flex()
        .gap(8)
        .px(10)
        .py(7)
        .rounded(8)
        .border_1()
        .border_color(t.border)
        .bg(t.surface)
        .items_center()
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(1)
            .child(
              div()
                .truncate()
                .text_size(12)
                .font_medium()
                .text_color(t.blocked)
                .child(`Archive failed · ${nameOf(a)}`),
            )
            .child(note([shortModel(a.model), a.closedAt && ago(a.closedAt)].filter(Boolean).join(" · "))),
        )
        .child(button(`fa-open-${a.id}`, "Open", false, () => this.openArchive(a)))
        .child(button(`fa-dim-${a.id}`, "Dismiss", false, (_e, cx) => dismissFailure(a.id, cx)));
    const finishedRow = (a: BottleAgent) =>
      h_flex()
        .gap(8)
        .items_center()
        .py(6)
        .border_b(1)
        .border_color(t.border)
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(2)
            .child(div().truncate().font_medium().child(nameOf(a)))
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .min_w(0)
                .child(div().truncate().text_size(11.5).text_color(t.dim).child(shortModel(a.model)))
                .child(
                  div()
                    .flex_none()
                    .text_size(11.5)
                    .text_color(a.state === "archived" ? t.muted : t.blocked)
                    .child(a.state === "archived" ? "Archived" : "Archive failed"),
                )
                .when(Boolean(a.closedAt), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(ago(a.closedAt!)))),
            ),
        )
        .child(button(`oa-${a.id}`, "Open", false, () => this.openArchive(a)));
    const editConnections = () =>
      v_flex()
        .gap(8)
        .child(labeled("Speaker URL", field(this.urlInput)))
        .child(labeled("Bottle machine", field(this.machineInput)))
        .child(labeled("Bottle URL (optional)", field(this.bottleInput)))
        .child(
          h_flex()
            .gap(8)
            .pt(2)
            .child(button("save", "Save", true, (_e, cx) => this.save(cx)))
            .child(note("Changing Speaker URL signs out.")),
        );
    // The header is the drag area of the window: its buttons and the body stop the press.
    const stop = (_e: unknown, cx: ViewContext) => cx.stop_propagation();
    const frame = (title: string, btns: AnyElement[], body: AnyElement) =>
      v_flex()
        .id("inbox")
        .size_full()
        .bg(t.popover)
        .text_color(t.foreground)
        .text_size(12.5)
        .track_focus(this.h)
        .on_key_down((e, cx) => this.key(e, cx))
        .child(
          h_flex()
            .h(44)
            .flex_none()
            .px(16)
            .justify_between()
            .items_center()
            .border_b(1)
            .border_color(t.border)
            .child(div().text_size(15).font_semibold().child(title))
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .children(btns)
                .child(
                  div()
                    .id("close")
                    .size(26)
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(7)
                    .text_color(t.dim)
                    .cursor_pointer()
                    .tooltip("Close (Esc)")
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_mouse_down("left", stop)
                    .on_click(() => closeOverlay(props().overlay))
                    .child(svg("mods/workspace-chrome/x.svg").size(15)),
                ),
            ),
        )
        .child(body.flex_1().min_h(0).on_mouse_down("left", stop));
    const shell = () =>
      v_flex()
        .id("inbox-body")
        .p(16)
        .gap(8)
        .overflow_y_scrollbar()
        .when(Boolean(this.error), (el) => el.child(note(this.error!, t.blocked)));

    if (this.view === "new") {
      const tpl = this.templates.find((x) => x.id === this.tpl) ?? this.templates[0];
      const alias = (m: BottleModel) => m.alias ?? m.id;
      const lockedLocal = this.localModel?.lockReason && this.localModel.active ? `local/${this.localModel.active}` : undefined;
      const allowed = (m: BottleModel) => m.up && (!lockedLocal || !m.id.startsWith("local/") || m.id === lockedLocal);
      const endpoints = [...new Set(this.models.map((m) => endpointOf(m.id)))];
      const defaultModel = this.models.find((m) => alias(m) === (this.model ?? tpl?.model)) ?? this.models[0];
      const endpoint = this.endpoint && endpoints.includes(this.endpoint) ? this.endpoint : defaultModel ? endpointOf(defaultModel.id) : endpoints[0];
      const endpointModels = this.models.filter((m) => endpointOf(m.id) === endpoint);
      const model =
        endpointModels.find((m) => alias(m) === (this.model ?? tpl?.model)) ??
        endpointModels.find((m) => lockedLocal && m.id === lockedLocal) ??
        endpointModels.find(allowed) ??
        endpointModels[0];
      const go = tpl && model && allowed(model) ? (_e: unknown, cx: ViewContext) => this.start(cx, tpl.id, alias(model)) : undefined;
      const back = (_e: unknown, cx: ViewContext) => {
        this.view = undefined;
        cx.notify();
      };
      return frame(
        `New agent${machine() ? ` · ${machine()}` : ""}`,
        [button("back", "Back", false, back)],
        shell()
          .when(Boolean(this.startNote), (el) =>
            el.child(note(this.startNote!, t.blocked)).child(
              h_flex().child(
                button("retry", "Retry", false, (_e, cx) => {
                  this.loadTemplates(cx);
                  cx.notify();
                }),
              ),
            ),
          )
          .child(
            labeled(
              "Template",
              chips(
                "tpl",
                this.templates.map((x) => [x.id, x.id]),
                tpl?.id,
                (id, cx) => {
                  this.tpl = id;
                  this.endpoint = undefined;
                  this.model = undefined;
                  cx.notify();
                },
              ),
            ),
          )
          .when(Boolean(tpl), (el) =>
            el.child(note(tpl!.label, t.muted)).when(Boolean(tpl!.extensions?.length), (el) => el.child(note(`Extensions: ${tpl!.extensions!.join(", ")}`))),
          )
          .when(endpoints.length > 1, (el) =>
            el.child(
              labeled(
                "Endpoint",
                chips(
                  "ep",
                  endpoints.map((ep) => {
                    const list = this.models.filter((m) => endpointOf(m.id) === ep);
                    const up = list.some((m) => m.up);
                    const lbl = !up ? `${ep} · down` : ep === "local" && lockedLocal ? `${ep} · ${this.localModel?.active}` : ep;
                    return [ep, lbl, true];
                  }),
                  endpoint,
                  (ep, cx) => {
                    this.endpoint = ep;
                    const list = this.models.filter((m) => endpointOf(m.id) === ep);
                    const pick =
                      list.find((m) => lockedLocal && m.id === lockedLocal) ??
                      list.find((m) => alias(m) === tpl?.model && allowed(m)) ??
                      list.find(allowed) ??
                      list[0];
                    this.model = pick ? alias(pick) : undefined;
                    cx.notify();
                  },
                ),
              ),
            ),
          )
          .child(
            labeled(
              "Model",
              chips(
                "mdl",
                endpointModels.map((m) => {
                  const ok = allowed(m);
                  const short = m.alias ?? shortModel(m.id);
                  const lbl = !m.up ? `${short} · down` : !ok ? `${short} · locked` : short;
                  return [alias(m), lbl, ok];
                }),
                model && alias(model),
                (m, cx) => {
                  this.model = m;
                  cx.notify();
                },
              ),
            ),
          )
          .when(Boolean(model), (el) =>
            el.child(
              note(
                `${model!.label}${!model!.up ? " · server down" : !allowed(model!) ? ` · locked to ${this.localModel?.active} (${this.localModel?.lockReason})` : ""}`,
                allowed(model!) ? t.dim : t.blocked,
              ),
            ),
          )
          .child(labeled("Task", Textarea.new(this.prompt).h(70).px(10).rounded(8).border_1().border_color(t.input).bg(t.background)))
          .child(labeled("Extra folders", field(this.folders)))
          .child(note("Optional speaker shares (read-only unless :rw)."))
          .child(
            h_flex()
              .pt(6)
              .child(button("start", this.launching ? "Starting…" : "Start agent", true, this.launching ? undefined : go)),
          ),
      );
    }

    const pending = [...this.pending].sort((a, b) => Number(this.highlight.has(b.id)) - Number(this.highlight.has(a.id)));
    this.top = token ? pending[0] : undefined;
    const attention = token ? pending.length + failures.length : 0;
    const signedOut = ready && !token;
    return frame(
      "Bottled agents",
      [
        button("new", "New agent", true, (_e, cx) => {
          this.view = "new";
          cx.notify();
        }),
        ...(publicUrl ? [button("web", "Web", false, web(""))] : []),
      ],
      shell()
        .children(
          [trouble("Speaker", token ? this.speakerErr : undefined, this.speakerAt), trouble("Bottle", this.bottleErr, this.bottleAt)].filter(
            Boolean,
          ) as AnyElement[],
        )
        .when(Boolean(this.note), (el) => el.child(note(this.note!, t.muted)))
        .when(signedOut, (el) =>
          el.child(heading("Sign in to decide requests")).child(
            withButton(
              this.password,
              button("reveal", this.revealed ? "Hide" : "Show", false, (_e, cx) => {
                this.reveal(!this.revealed);
                cx.notify();
              }),
              button("signin", this.signingIn ? "Signing in…" : "Sign in", true, this.signingIn ? undefined : (_e, cx) => this.signIn(cx)),
            ),
          ),
        )
        .when(Boolean(token) && (attention > 0 || (!this.agents.length && !this.localModel)), (el) =>
          el
            .child(attention ? heading(`Needs attention (${attention})`) : note("Nothing needs attention."))
            .children(pending.map((r, i) => card(r, i === 0)))
            .children(failures.map(failureRow)),
        )
        .when(ready && this.agents.length > 0, (el) => el.child(heading(`Current agents (${this.agents.length})`)).children(this.agents.map(agent)))
        .when(ready && Boolean(this.localModel), (el) => {
          const lm = this.localModel!;
          const locked = Boolean(lm.lockReason);
          const status = this.switchingModel ? `loading ${this.switchingModel}…` : !lm.up ? "down" : lm.active ? `${lm.active} · loaded` : "none loaded";
          return el.child(
            v_flex()
              .mt(6)
              .p(10)
              .gap(7)
              .rounded(9)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .child(
                h_flex()
                  .justify_between()
                  .items_center()
                  .child(div().text_size(12).font_semibold().child("Local model"))
                  .child(
                    div()
                      .text_size(11.5)
                      .text_color(!lm.up ? t.blocked : t.muted)
                      .child(status),
                  ),
              )
              .child(
                chips(
                  "lm",
                  lm.models.map((m) => [m.id, m.status === "loading" ? `${m.id}…` : m.id, !this.switchingModel && (!locked || m.id === lm.active)]),
                  lm.active,
                  (m, cx) => {
                    if (m !== lm.active) this.switchLocalModel(cx, m);
                  },
                ),
              )
              .when(locked, (box) => box.child(note(`Locked · ${lm.lockReason}`, t.muted))),
          );
        })
        .when(ready && this.finished.length > 0, (el) =>
          el.child(disclosure("finished", `Recently finished (${this.finished.length})`, () => v_flex().children(this.finished.map(finishedRow)))),
        )
        .child(disclosure("conn", "Connections", editConnections)),
    );
  }

  // The docked section, styled like sheet-side's Agents list: a heading with the waiting count, one row per bottle agent.
  side(t: Record<string, Color>, cx: ViewContext, ready: boolean) {
    const on = Boolean(this.active());
    if (on && !this.wasActive) this.refresh(cx); // Herdr shown again or the inbox closed
    this.wasActive = on;
    const waiting = token ? this.pending.length : 0;
    if (waiting !== this.badge) setBadge?.(waiting ? String(waiting) : null);
    this.badge = waiting;
    const notice = !ready ? "Set up Speaker" : !token ? "Sign in to see approvals" : this.speakerErr && "Speaker unreachable";
    const empty = this.bottleErr ? "bottle unreachable" : this.bottleIdle ? "bottle idle" : this.bottleAt && !this.agents.length && "No bottle agents";
    const open = () => openInbox({});
    return v_flex()
      .size_full()
      .min_h(0)
      .text_size(13)
      .child(
        h_flex()
          .id("speaker-head")
          .h(30)
          .flex_none()
          .mx(8)
          .mt(6)
          .px(8)
          .gap(6)
          .items_center()
          .justify_between()
          .cursor_pointer()
          .text_size(11.5)
          .font_medium()
          .text_color(t.dim)
          .hover((s) => s.text_color(t.foreground))
          .on_click(open)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child("Bottled agents")
              .when(waiting > 0, (el) => el.child(div().text_color(t.blocked).child(`${waiting} waiting`))),
          )
          .when(ready, (el) =>
            el.child(
              h_flex()
                .id("speaker-new")
                .size(26)
                .flex_none()
                .items_center()
                .justify_center()
                .rounded(7)
                .tooltip("New agent")
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click(() => openInbox({ view: "new" }))
                .child(svg("mods/workspace-chrome/plus.svg").size(15)),
            ),
          ),
      )
      .child(
        v_flex()
          .id("speaker-agents")
          .flex_1()
          .min_h(0)
          .px(8)
          .overflow_y_scrollbar()
          .mode("hover")
          .children(
            this.agents.map((a) => {
              const waits = a.pendingRequests.length > 0;
              return h_flex()
                .id(`speaker-${a.id}`)
                .h(30)
                .px(8)
                .gap(7)
                .rounded(7)
                .flex_none()
                .items_center()
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click(open)
                .child(div().flex_1().min_w(0).truncate().child(this.nameOf(a)))
                .child(
                  div()
                    .max_w(130)
                    .truncate()
                    .text_size(11.5)
                    .text_color(waits ? t.blocked : t.dim)
                    .child(this.status(a)),
                );
            }),
          )
          .when(Boolean(notice), (el) =>
            el.child(
              h_flex()
                .id("speaker-notice")
                .h(30)
                .px(8)
                .gap(4)
                .flex_none()
                .items_center()
                .rounded(7)
                .cursor_pointer()
                .text_color(t.blocked)
                .hover((s) => s.bg(t.hover))
                .on_click(open)
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .child(notice as string),
                )
                .child(svg("mods/workspace-chrome/chevron-right.svg").size(11)),
            ),
          )
          .when(Boolean(empty), (el) =>
            el.child(
              div()
                .px(8)
                .text_size(12)
                .text_color(this.bottleErr ? t.blocked : t.dim)
                .child(empty as string),
            ),
          ),
      );
  }
}
