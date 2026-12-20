// Speaker's approvals and bottle agents in Herdr.
// Docked copy (props: { part: "side" }): persistent sidebar with waiting approval cards, running bottle agents, and a 1-line health footer.
// Floating popup (props().overlay): single-purpose window for one task at a time — "approve", "new", or "config".
// Web deep links use speaker's public URL (from sign-in); the browser UI refuses other addresses.
// The token lives in memory, and on macOS in the Keychain / on Windows in a DPAPI blob under appHome().
// Bind a key: "alt-s": "speaker.open".
import { View, div, svg } from "gpui-kit";
import type { Element as AnyElement, Context as ViewContext } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, Button } from "gpui-base";
import { readFile, writeFile } from "fs/promises";
import * as herdr from "herdr";

declare const TextDecoder: new () => { decode(input?: Uint8Array, opts?: { stream?: boolean }): string };

const { appHome, closeOverlay, exec, nextCommand, notify, openOverlay, props, run, setShared, shared, terminals, theme, window } = herdr;
const { checking, setBadge } = herdr as typeof herdr & {
  checking?: () => boolean;
  setBadge?: (v: string | null) => void;
};

type Color = `#${string}`;
type PopupMode = "approve" | "new" | "config";
type Settings = { url?: string; bottle?: string; machine?: string };
type PendingItem = {
  key?: string;
  item: string;
  kind?: string;
  grant?: { resource: string; action: string; params?: Record<string, unknown> };
  title?: string;
  label?: string;
  summary?: string;
  scopeLabel?: string;
  tier?: "routine" | "notable" | "sensitive";
  wider?: boolean;
  readOnly?: boolean;
  warning?: string;
  hint?: string;
  risk?: string;
};
type PendingCard = {
  id: string;
  subject?: string;
  type?: string;
  who: { label: string; agent?: string; via?: string; source?: string; key?: string; at?: number };
  items: PendingItem[];
  reason?: string;
  template?: string;
  duration?: string;
  durations?: string[];
  createdAt: number;
};
type ActiveGrant = {
  id?: string;
  subject: string;
  item?: string;
  label?: string;
  scopeLabel?: string;
  readOnly?: boolean;
  expiresAt: string | null;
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
type BottleTemplate = {
  id: string;
  label: string;
  model?: string;
  extensions?: string[];
  file?: string; // the agent file on the bottle machine
  mode?: "fresh" | "resume";
  scheduleText?: string;
  nextRun?: string;
};
type BottleModel = { id: string; alias?: string; label: string; up: boolean };
type LocalModelState = {
  up: boolean;
  upstream?: string;
  active?: string;
  inferencing?: boolean;
  busy?: boolean;
  holders: { id: string; name: string; model: string }[];
  lockReason?: string;
  models: { id: string; label: string; status: string }[];
};
type GroupedRow = {
  icon: string;
  tier: "routine" | "notable" | "sensitive";
  res: string;
  op: string;
  scope: string;
  any: boolean;
};

const settings = () => shared("speaker.settings") as Settings | undefined;
const shortModel = (id?: string) => (id ? (id.split("/").pop() ?? id) : "");
const endpointOf = (id: string) => (id.includes("/") ? id.split("/")[0]! : "other");
const alpha = (hex: Color, aa: string): Color => (hex.length === 7 ? `${hex}${aa}` : hex) as Color;
const seen = new Set<string>(); // shared by the docked and popup copies so a request is toasted once
let token: string | undefined; // the owner API bearer token; gone when the speaker URL changes or speaker answers 401 (kept in the OS vault, see below)
let canDecide = false; // false while only a view token is held (Setup: Herdr can always see requests); approve/deny then need the password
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

// OS-protected token storage: macOS Keychain, Windows DPAPI (user-scoped blob in appHome()). Linux has no protected store, so it
// keeps only a view token, in a mode-0600 file (and the 12-hour token stays in memory).
// The secret is "<speaker url> <public url> <token> <d|v>" (d: can decide, v: view only), so a token never goes to another URL. The token travels on argv (security has no stdin form).
const psQuote = (s: string) => s.replace(/'/g, "''"); // inside a PowerShell single-quoted string
const secretFile = () => psQuote(`${appHome()}\\speaker.token`);
const ps = (script: string) => exec("powershell.exe", ["-NoProfile", "-Command", script]);
const viewFile = () => `${appHome()}/speaker.view`;
const vaults = {
  linux: {
    load: async () => ({ code: 0, stdout: await readFile(viewFile(), "utf8") }),
    save: async (_url: string, secret: string) => ({ code: 0, stdout: await writeFile(viewFile(), secret, { mode: 0o600 }).then(() => "") }),
    clear: async () => ({ code: 0, stdout: await writeFile(viewFile(), "", { mode: 0o600 }).then(() => "") }),
  },
  macos: {
    load: (url: string) => exec("security", ["find-generic-password", "-s", "speaker-herdr", "-a", url, "-w"]),
    save: (url: string, secret: string) => exec("security", ["add-generic-password", "-U", "-s", "speaker-herdr", "-a", url, "-w", secret]),
    clear: (url: string) => exec("security", ["delete-generic-password", "-s", "speaker-herdr", "-a", url]),
  },
  windows: {
    load: () => ps(`(New-Object PSCredential 'x', (ConvertTo-SecureString (Get-Content '${secretFile()}'))).GetNetworkCredential().Password`),
    save: (_url: string, secret: string) =>
      ps(`ConvertTo-SecureString '${psQuote(secret)}' -AsPlainText -Force | ConvertFrom-SecureString | Set-Content '${secretFile()}'`),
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
  const [at, pub, saved, kind] = ((await vault("load", url)) ?? "").split(" ");
  if (at === url && saved) [publicUrl, token, canDecide] = [pub, saved, kind === "d"];
}
const forget = () => {
  void vault("clear", settings()?.url);
  token = publicUrl = undefined;
  canDecide = false;
};

async function api<T = unknown>(path: string, body?: unknown): Promise<T> {
  const url = `${settings()!.url}/admin/api${path}`;
  const what = `speaker ${body !== undefined ? "POST" : "GET"} ${url} ->`;
  const response = await fetch(url, {
    method: body !== undefined ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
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

// Runs a program; a failure throws its stderr (or stdout) so the UI shows it.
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

// A single-purpose window with a key: opening it again replaces the open one in place.
const openPopup = (mode: PopupMode, extra: Record<string, unknown> = {}) => {
  const height = mode === "new" ? 520 : mode === "config" ? 470 : 450;
  openOverlay({ mod: "speaker", kind: "window", key: "speaker", width: 480, height, props: { mode, ...extra } });
};

const closed = ["closing", "archived", "failed-archive"]; // bottle agents that are over
const span = (ms: number) =>
  ms < 60_000
    ? `${Math.max(1, Math.floor(ms / 1000))}s`
    : ms < 3_600_000
      ? `${Math.floor(ms / 60_000)}m`
      : ms < 48 * 3_600_000
        ? `${Math.floor(ms / 3_600_000)}h`
        : `${Math.floor(ms / 86_400_000)}d`;
const since = (when: number | string) => {
  const t = typeof when === "string" ? Date.parse(when) : when; // epoch ms or ISO
  return Number.isFinite(t) ? span(Math.max(0, Date.now() - t)) : "";
};
const until = (when: string | null) => {
  if (!when) return "";
  const t = Date.parse(when);
  return Number.isFinite(t) ? span(Math.max(0, t - Date.now())) : "";
};
const ago = (when: number | string) => (since(when) ? `${since(when)} ago` : "");

// bottle run -d can outlast exec's 30 s limit, so it runs in a bottle-space terminal (removed on success; on failure it waits for Enter).
const startScript = 'bottle "$@" || { echo; echo "bottle run failed; press Enter to close"; read -r _; }';

const tierRank = { routine: 0, notable: 1, sensitive: 2 } as const;
const maxTier = (items: PendingItem[]): "routine" | "notable" | "sensitive" =>
  items.reduce<"routine" | "notable" | "sensitive">(
    (best, i) => ((tierRank[i.tier ?? "routine"] ?? 0) > tierRank[best] ? (i.tier ?? "routine") : best),
    "routine",
  );

const iconFor = (kind?: string) => {
  if (kind === "ssh") return "mods/workspace-chrome/terminal.svg";
  if (kind === "site") return "mods/speaker/globe.svg";
  if (kind === "browser") return "mods/speaker/browser.svg";
  if (kind === "folder") return "mods/workspace-chrome/folder.svg";
  return "mods/workspace-chrome/server.svg";
};

const groupRequestItems = (items: PendingItem[]): GroupedRow[] => {
  const sites = items.filter((i) => i.kind === "site");
  const rows: GroupedRow[] = [];
  for (const i of items) {
    if (i.kind === "site" && sites.length > 1) continue;
    const res = i.title || i.grant?.resource || i.label || i.item;
    const op =
      i.kind === "ssh"
        ? "Run"
        : i.kind === "browser"
          ? "Browser"
          : i.kind === "site"
            ? "1 site"
            : i.readOnly === true
              ? "Read only"
              : i.readOnly === false
                ? "Read & write"
                : i.grant?.action || i.kind || "Access";
    const scope = i.scopeLabel || i.summary || i.label || i.item;
    const any = Boolean(i.wider || /\ball\b|\*/i.test(i.scopeLabel ?? ""));
    rows.push({ icon: iconFor(i.kind), tier: i.tier ?? "routine", res, op, scope, any });
  }
  if (sites.length > 1) {
    const names = sites.map((s) => s.scopeLabel || s.label || s.title || s.item);
    const preview = names.length > 2 ? `${names.slice(0, 2).join(", ")}, +${names.length - 2}` : names.join(", ");
    rows.push({ icon: iconFor("site"), tier: maxTier(sites), res: "Web", op: `${sites.length} sites`, scope: preview, any: false });
  }
  return rows;
};

const wantsSummary = (r: PendingCard) => {
  const sites = r.items.filter((i) => i.kind === "site");
  const names: string[] = [];
  for (const i of r.items) {
    if (i.kind === "site" && sites.length > 1) continue;
    const n = i.title || i.grant?.resource || i.label || i.item;
    if (!names.includes(n)) names.push(n);
  }
  if (sites.length > 1) names.push("Web");
  return names.join(", ") || "access";
};

const stop = (_e: unknown, cx: ViewContext) => cx.stop_propagation();

export default class Speaker extends View {
  popup: boolean;
  overlayId: string | undefined;
  mode: PopupMode;
  reqId: string | undefined;
  durPick: Record<string, string>;
  deciding: boolean;
  pending: PendingCard[];
  grants: ActiveGrant[];
  agents: BottleAgent[];
  templates: BottleTemplate[];
  models: BottleModel[];
  localModel: LocalModelState | undefined;
  loadingTemplates: boolean;
  wasActive: boolean;
  lastRev: number;
  h: ReturnType<ViewContext["focus_handle"]>;
  password: ReturnType<typeof InputState.new>;
  urlInput: ReturnType<typeof InputState.new>;
  bottleInput: ReturnType<typeof InputState.new>;
  machineInput: ReturnType<typeof InputState.new>;
  prompt: ReturnType<typeof TextareaState.new>;
  folders: ReturnType<typeof InputState.new>;
  compactAt: ReturnType<typeof InputState.new>;
  sse: { aborted: boolean; abort(): void } | undefined;
  error: string | undefined;
  startNote: string | undefined;
  speakerAt: number | undefined;
  speakerErr: string | undefined;
  bottleAt: number | undefined;
  bottleErr: string | undefined;
  bottleIdle: boolean;
  signingIn: boolean;
  revealed: boolean;
  launching: boolean;
  tpl: string | undefined;
  endpoint: string | undefined;
  model: string | undefined;
  confirmAttachId: string | undefined;
  confirmStopId: string | undefined;
  hoveredAgent: string | undefined;
  sidebarMsg: string | undefined;
  badge: number | undefined;

  init(_props: unknown, cx: ViewContext) {
    this.overlayId = props()?.overlay as string | undefined;
    this.popup = Boolean(this.overlayId);
    this.mode = (props()?.mode as PopupMode | undefined) ?? "approve";
    this.reqId = props()?.reqId as string | undefined;
    this.durPick = {};
    this.deciding = false;
    log(`${this.popup ? `popup:${this.mode}` : "side"} start: speaker ${settings()?.url}, bottle ${settings()?.bottle}, machine ${machine()}`);
    this.pending = [];
    this.grants = [];
    this.agents = [];
    this.templates = [];
    this.models = [];
    this.loadingTemplates = false;
    this.wasActive = true;
    this.lastRev = (shared("speaker.rev") as number | undefined) ?? 0;

    if (this.popup) {
      this.h = cx.focus_handle();
      setShared("speaker.inbox", this.overlayId);
      setShared("speaker.activeReq", this.mode === "approve" ? (this.reqId ?? null) : null);
      const field = (placeholder: string, value = "") => InputState.new({ placeholder, value });
      this.password = InputState.new({ placeholder: "Owner password" });
      this.password.set_masked(true);
      this.password.on("submit", (_e, cx) => this.signIn(cx));
      this.urlInput = field("https://speaker.example.org", settings()?.url);
      this.bottleInput = field("http://127.0.0.1:7001", settings()?.bottle);
      this.machineInput = field("remote-box", settings()?.machine);
      for (const input of [this.urlInput, this.bottleInput, this.machineInput]) input.on("submit", (_e, cx) => this.save(cx));
      this.prompt = TextareaState.new({ placeholder: "What should this agent work on?", rows: 3 });
      this.folders = field("docs, project:rw");
      this.compactAt = field("e.g. 100000");
      if (this.mode === "new") this.loadTemplates(cx);
    } else {
      setShared("speaker.inbox", false);
      setShared("speaker.activeReq", null);
      cx.spawn(async () => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "new") openPopup("new");
          else if (cmd === "signin" || !settings()?.url || !token) openPopup("config");
          else if (this.pending.length > 0) openPopup("approve", { reqId: this.pending[0]!.id });
          else openPopup("config");
        }
      });
    }

    cx.spawn(async (cx) => {
      await loadToken();
      if (this.popup) {
        if (this.mode === "approve" && (!settings()?.url || !token)) this.mode = "config";
        if (this.mode === "config") (!settings()?.url ? this.urlInput : token ? this.h : this.password).focus();
        else this.h.focus();
      }
      this.act(cx, async () => {});
      this.watchEvents(cx);
    });
    cx.timer.every(30_000, (cx) => this.refresh(cx));
  }

  async close() {
    this.sse?.abort();
    if (this.popup && shared("speaker.inbox") === this.overlayId) {
      setShared("speaker.inbox", false);
      setShared("speaker.activeReq", null);
      setShared("speaker.rev", Date.now());
    }
  }

  active() {
    return this.popup || ((window() as { visible?: boolean } | undefined)?.visible && !shared("speaker.inbox"));
  }

  refresh(cx: ViewContext) {
    if (this.active()) this.act(cx, async () => {});
  }

  watchEvents(cx: ViewContext) {
    this.sse?.abort();
    if (!token || !settings()?.url) return;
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

  act(cx: ViewContext, action: (cx: ViewContext) => Promise<unknown>) {
    cx.spawn(async (cx) => {
      try {
        await action(cx);
        this.error = undefined;
      } catch (error) {
        this.error = (error as Error).message;
      }
      await Promise.all([this.loadSpeaker(), this.loadAgents()]);
      if (this.popup) {
        for (const r of this.pending) seen.add(r.id);
      } else {
        for (const r of this.pending.filter((r) => !seen.has(r.id))) {
          seen.add(r.id);
          notify({
            title: `${r.who.label} asks for access`,
            body: wantsSummary(r),
            level: "warning",
            action: { name: "speaker.open" },
          });
        }
      }
      cx.notify();
    });
  }

  async loadSpeaker() {
    if (!token || !settings()?.url) return;
    try {
      this.pending = (await api<{ pending: PendingCard[] }>("/pending")).pending;
      if (this.popup && this.mode === "approve") this.grants = (await api<{ grants: ActiveGrant[] }>("/active")).grants;
      [this.speakerAt, this.speakerErr] = [Date.now(), undefined];
    } catch (error) {
      this.speakerErr = (error as Error).message;
    }
  }

  loading?: Promise<void>;
  loadAgents() {
    return (this.loading ??= this.fetchAgents().finally(() => (this.loading = undefined)));
  }

  async fetchAgents() {
    const bottle = settings()?.bottle || (machine() ? "bottle ls --json" : "http://127.0.0.1:7001");
    let answered = false;
    try {
      let state: { agents: BottleAgent[]; hasModelSwitcher?: boolean };
      if (bottle.startsWith("http")) {
        const response = await fetch(`${bottle}/api/state`);
        answered = true;
        log(`bottle ${bottle} -> ${response.status}`);
        if (!response.ok) throw new Error(`bottle answered ${response.status}`);
        state = (await response.json()) as typeof state;
      } else {
        state = JSON.parse((await must("bottle", ["ls", "--json"], machine())).stdout);
      }
      this.agents = state.agents.filter((a) => !closed.includes(a.state));
      if (state.hasModelSwitcher) {
        try {
          if (bottle.startsWith("http")) {
            const res = await fetch(`${bottle}/api/local-model`);
            this.localModel = res.ok ? ((await res.json()) as LocalModelState) : undefined;
          } else {
            this.localModel = JSON.parse((await must("bottle", ["model", "--json"], machine())).stdout) as LocalModelState;
          }
        } catch {
          this.localModel = undefined;
        }
      } else {
        this.localModel = undefined;
      }
      [this.bottleAt, this.bottleErr, this.bottleIdle] = [Date.now(), undefined, false];
    } catch (error) {
      const message = (error as Error).message;
      log(`bottle ${bottle} -> ${message}`);
      this.bottleIdle = bottle.startsWith("http") ? !answered && !settings()?.bottle : message.includes("it is not running");
      if (this.bottleIdle) {
        this.agents = [];
        this.bottleErr = undefined;
        return;
      }
      this.bottleErr = bottle.startsWith("http") && machine() ? `${message} (clear Bottle URL to ask through ${machine()})` : message;
    }
  }

  loadTemplates(cx: ViewContext) {
    this.startNote = undefined;
    this.loadingTemplates = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        ({ templates: this.templates, models: this.models } = JSON.parse((await must("bottle", ["templates", "--json"], machine())).stdout));
      } catch (error) {
        this.startNote = `bottle templates: ${(error as Error).message}`;
      } finally {
        this.loadingTemplates = false;
      }
      cx.notify();
    });
  }

  toast(msg: string) {
    setShared("speaker.toast", msg);
    this.sidebarMsg = msg;
  }

  signIn(cx: ViewContext) {
    if (this.signingIn || !this.password.value()) return;
    this.signingIn = true;
    cx.notify();
    this.act(cx, async (cx) => {
      try {
        const signed = await api<{ token: string; viewToken?: string; level?: string; publicUrl: string }>("/signin", {
          password: this.password.value(),
          remember: true,
        });
        ({ token, publicUrl } = signed);
        canDecide = true;
        // Setup decides what is kept: at "view" only the view token (the 12-hour token stays in memory); at "decide" the decide
        // token on macOS/Windows, but on Linux still only the view token.
        const keep = signed.viewToken && (signed.level === "view" || window()?.platform === "linux") ? `${signed.viewToken} v` : `${token} d`;
        void vault("save", settings()!.url, `${settings()!.url} ${publicUrl} ${keep}`);
        this.password.set_value("");
        this.reveal(false);
        this.h.focus();
        this.watchEvents(cx);
        setShared("speaker.rev", Date.now());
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
    this.act(cx, async () => {
      const clean = (input: ReturnType<typeof InputState.new>) => input.value().trim().replace(/\/$/, "");
      const next = { url: clean(this.urlInput), bottle: clean(this.bottleInput), machine: clean(this.machineInput) };
      if (!next.url) throw new Error("Speaker URL is required");
      if (next.url !== settings()?.url) {
        this.sse?.abort();
        forget();
        this.pending = [];
        this.grants = [];
        this.speakerAt = this.speakerErr = undefined;
      }
      if (next.bottle !== settings()?.bottle || next.machine !== settings()?.machine) {
        this.agents = [];
        this.localModel = undefined;
        this.bottleAt = this.bottleErr = undefined;
      }
      setShared("speaker.settings", next);
      setShared("speaker.rev", Date.now());
      if (token) closeOverlay(props().overlay);
    });
  }

  decide(cx: ViewContext, r: PendingCard, allow: boolean, duration: string) {
    if (this.deciding) return;
    this.deciding = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (!canDecide) throw new Error("Herdr only holds a view token; sign in with the password to decide");
        if (allow) await api(`/requests/${r.id}/approve`, { duration });
        else await api(`/requests/${r.id}/deny`, {});
        this.error = undefined;
        this.toast(`${allow ? `Allowed ${duration}` : "Denied"}: ${r.who.label}`);
        await this.loadSpeaker();
        setShared("speaker.rev", Date.now());
        if (this.pending.length > 0) {
          this.reqId = this.pending[0]!.id;
          setShared("speaker.activeReq", this.reqId);
        } else {
          setShared("speaker.activeReq", null);
          closeOverlay(props().overlay);
        }
      } catch (error) {
        this.error = (error as Error).message;
      } finally {
        this.deciding = false;
      }
      cx.notify();
    });
  }

  attachAgent(cx: ViewContext, a: BottleAgent) {
    this.confirmAttachId = undefined;
    this.act(cx, async () => {
      const find = () => terminals().find((t) => t.name === `pi-${a.id}`);
      if (!find()) {
        await must("hc", [
          "run",
          ...onMachine(),
          "--bg",
          "--no-parent",
          "--name",
          `pi-${a.id}`,
          "--label",
          "herdr.space=bottle",
          "--label",
          `herdr.tab=${a.id}`,
          "--",
          "bottle",
          "attach",
          a.id,
        ]);
        for (let i = 0; i < 10 && !find(); i++) await exec("sleep", ["0.3"], { on: machine() });
      }
      const term = find();
      if (!term) throw new Error(`terminal pi-${a.id} did not appear`);
      run("pane.focus", { terminal: term.address });
      this.toast(`Attached ${this.nameOf(a)}`);
    });
  }

  stopAgent(cx: ViewContext, a: BottleAgent) {
    this.confirmStopId = undefined;
    this.act(cx, async () => {
      await must("bottle", ["stop", a.id], machine());
      this.toast(`Stopped & archived ${this.nameOf(a)}`);
    });
  }

  // The owner edits the agent file (schedule, mode, compactAt, prompt) in their own editor, in a terminal on the bottle machine.
  editTemplate(cx: ViewContext, tpl: BottleTemplate) {
    this.act(cx, async () => {
      await must("hc", [
        "run",
        ...onMachine(),
        "--bg",
        "--rm",
        "--no-parent",
        "--name",
        `edit-${tpl.id}`,
        "--label",
        "herdr.space=bottle",
        "--label",
        `herdr.tab=edit-${tpl.id}`,
        "--",
        "sh",
        "-c",
        'exec ${EDITOR:-nano} "$1"',
        "sh",
        tpl.file!,
      ]);
      const find = () => terminals().find((t) => t.name === `edit-${tpl.id}`);
      for (let i = 0; i < 6 && !find(); i++) await exec("sleep", ["0.25"], { on: machine() });
      const tab = find();
      if (tab) run("pane.focus", { terminal: tab.address });
      closeOverlay(props().overlay);
    });
  }

  start(cx: ViewContext, template: string, model: string) {
    if (this.launching) return;
    this.launching = true;
    cx.notify();
    cx.spawn(async (cx) => {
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
          ...(this.compactAt.value().trim() ? ["--compact-at", this.compactAt.value().trim()] : []),
          ...(prompt ? ["--", prompt] : []),
        ]);
        const find = () => terminals().find((t) => t.name === name);
        for (let i = 0; i < 6 && !find(); i++) await exec("sleep", ["0.25"], { on: machine() });
        const tab = find();
        if (tab) run("pane.focus", { terminal: tab.address });
        this.prompt.set_value("");
        this.folders.set_value("");
        this.compactAt.set_value("");
        this.toast(`Launched ${template} on ${shortModel(model)}`);
        setShared("speaker.rev", Date.now());
        closeOverlay(props().overlay);
      } catch (error) {
        this.error = (error as Error).message;
      } finally {
        this.launching = false;
      }
      cx.notify();
    });
  }

  openWeb(cx: ViewContext, suffix = "") {
    const base = (publicUrl || settings()?.url)?.replace(/\/$/, "");
    if (base) cx.open_url(`${base}/admin${suffix}`);
  }

  currentRequest(): { idx: number; card: PendingCard | undefined } {
    if (!this.pending.length) return { idx: 0, card: undefined };
    const found = this.reqId ? this.pending.findIndex((r) => r.id === this.reqId) : 0;
    const idx = found >= 0 ? found : 0;
    return { idx, card: this.pending[idx] };
  }

  stepRequest(delta: number, cx: ViewContext) {
    if (this.pending.length < 2) return;
    const { idx } = this.currentRequest();
    const next = (idx + delta + this.pending.length) % this.pending.length;
    this.reqId = this.pending[next]!.id;
    setShared("speaker.activeReq", this.reqId);
    cx.notify();
  }

  key(e: { key: string; keystroke: string }, cx: ViewContext) {
    if (e.key === "escape") {
      closeOverlay(props().overlay);
      return;
    }
    if (this.mode !== "approve" || !this.h.is_focused() || e.keystroke !== e.key) return;
    const { card } = this.currentRequest();
    if (!card) return;
    const dur = this.durPick[card.id] ?? card.duration ?? card.durations?.[0] ?? "1h";
    if (e.key === "a") this.decide(cx, card, true, dur);
    else if (e.key === "d") this.decide(cx, card, false, dur);
    else if (e.key === "w") this.openWeb(cx, `?request=${card.id}#request-${card.id}`);
    else if (e.key === "left") this.stepRequest(-1, cx);
    else if (e.key === "right") this.stepRequest(1, cx);
  }

  nameOf(a: BottleAgent) {
    return this.agents.filter((x) => x.name === a.name).length > 1 ? `${a.name} (${a.id.slice(0, 6)})` : a.name;
  }

  healthSummary(t: Record<string, Color>) {
    const ready = Boolean(settings()?.url);
    const speakerOk = ready && Boolean(token) && !this.speakerErr;
    const speakerColor = this.speakerErr ? t.blocked : speakerOk ? t.done : t.dim;
    const speakerText = !ready ? "not configured" : !token ? "signed out" : this.speakerErr ? `unreachable (${this.speakerErr})` : "connected";

    const vmOk = !this.bottleErr;
    const vmColor = this.bottleErr ? t.blocked : this.bottleAt || this.bottleIdle ? t.done : t.dim;
    const vmText = this.bottleErr
      ? `unreachable (${this.bottleErr})`
      : this.agents.length
        ? `${this.agents.length} agent${this.agents.length === 1 ? "" : "s"}`
        : this.bottleIdle
          ? "idle"
          : "ready";

    const lm = this.localModel;
    const lmLoading = Boolean(lm?.models.some((m) => m.status === "loading"));
    const lmSpin = Boolean(lm?.inferencing || lmLoading);
    const lmColor = !lm ? t.dim : !lm.up ? t.blocked : lmSpin ? t.working : lm.active ? t.done : t.dim;
    const lmLabel = lm?.active ? shortModel(lm.active) : "LLM";
    const lmState = !lm ? "not configured" : !lm.up ? "unreachable" : lmLoading ? "loading" : lm.inferencing ? "inferencing" : lm.active ? "idle" : "unloaded";

    const tip = `Speaker: ${speakerText} · VM host: ${vmText}${lm ? ` · Inference: ${lmLabel} (${lmState})` : ""} — click for details`;
    return { speakerColor, speakerText, vmOk, vmColor, vmText, lm, lmSpin, lmColor, lmLabel, lmState, tip };
  }

  render(cx: ViewContext) {
    const t = theme() as Record<string, Color>;
    const ready = Boolean(settings()?.url);
    if (!this.popup) return this.renderSide(t, cx, ready);
    return this.renderPopup(t, cx, ready);
  }

  renderPopup(t: Record<string, Color>, cx: ViewContext, ready: boolean) {
    const btn = (
      id: string,
      label: string,
      variant: "primary" | "default" | "ghost",
      onClick?: (_e: unknown, cx: ViewContext) => void,
      hint?: string | false,
    ) =>
      Button.new(id)
        .flex()
        .items_center()
        .gap(5)
        .h(28)
        .px(11)
        .rounded(6)
        .border_1()
        .border_color(variant === "primary" ? t.solid : variant === "ghost" ? alpha(t.border, "00") : t.input)
        .bg(variant === "primary" ? t.solid : variant === "ghost" ? alpha(t.background, "00") : t.raised)
        .text_color(variant === "primary" ? t.solid_foreground : variant === "ghost" ? t.muted : t.foreground)
        .text_size(12)
        .when(variant === "primary", (el) => el.font_semibold())
        .child(label)
        .when(Boolean(hint), (el) =>
          el.child(
            div()
              .opacity(0.55)
              .text_size(11)
              .child(hint as string),
          ),
        )
        .disabled(!onClick)
        .on_mouse_down("left", stop)
        .when(Boolean(onClick), (el) =>
          el
            .cursor_pointer()
            .hover((s) => (variant === "ghost" ? s.bg(t.hover).text_color(t.foreground) : s.opacity(0.88)))
            .on_click(onClick!),
        )
        .when(!onClick, (el) => el.opacity(0.45));

    const iconBtn = (id: string, iconPath: string, title: string, onClick: (_e: unknown, cx: ViewContext) => void) =>
      div()
        .id(id)
        .size(24)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .text_color(t.muted)
        .cursor_pointer()
        .tooltip(title)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stop)
        .on_click(onClick)
        .child(svg(iconPath).size(14));

    const note = (text: string, color = t.dim) => div().text_size(11.5).text_color(color).child(text);
    const field = (state: ReturnType<typeof InputState.new>) => Input.new(state).h(32).px(9).rounded(7).border_1().border_color(t.input).bg(t.surface);
    const labeled = (label: string, hint: string | undefined, input: AnyElement) =>
      v_flex()
        .gap(4)
        .child(
          h_flex()
            .gap(4)
            .items_center()
            .child(div().text_size(11.5).font_medium().text_color(t.muted).child(label))
            .when(Boolean(hint), (el) => el.child(div().text_size(11).text_color(t.dim).child(hint!))),
        )
        .child(input);

    const chips = (id: string, items: [string, string, boolean?][], current: string | undefined, pick: (v: string, cx: ViewContext) => void) =>
      h_flex()
        .gap(5)
        .flex_wrap()
        .children(
          items.map(([value, label, usable = true]) => {
            const on = current === value;
            return div()
              .id(`${id}-${value}`)
              .px(9)
              .py(4)
              .rounded(6)
              .border_1()
              .border_color(on ? t.accent : t.border)
              .text_size(11.5)
              .bg(on ? t.selected : t.surface)
              .text_color(on ? t.foreground : t.muted)
              .when(on, (el) => el.font_semibold())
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

    const frame = (title: string, rightHead: AnyElement[], body: AnyElement) =>
      v_flex()
        .id("popup")
        .size_full()
        .bg(t.popover)
        .text_color(t.foreground)
        .text_size(12.5)
        .track_focus(this.h)
        .on_key_down((e, cx) => this.key(e, cx))
        .child(
          h_flex()
            .h(42)
            .flex_none()
            .px(14)
            .justify_between()
            .items_center()
            .bg(t.chrome)
            .border_b(1)
            .border_color(t.border)
            .child(div().text_size(14).font_semibold().child(title))
            .child(
              h_flex()
                .gap(4)
                .items_center()
                .children(rightHead)
                .child(iconBtn("close", "mods/workspace-chrome/x.svg", "Close (Esc)", () => closeOverlay(props().overlay))),
            ),
        )
        .child(
          v_flex()
            .id("popup-body")
            .flex_1()
            .min_h(0)
            .p(14)
            .gap(11)
            .overflow_y_scrollbar()
            .on_mouse_down("left", stop)
            .when(Boolean(this.error), (el) => el.child(note(this.error!, t.blocked)))
            .child(body),
        );

    if (this.mode === "approve") {
      const { idx, card } = this.currentRequest();
      if (!card) {
        return frame(
          "Access request",
          [],
          v_flex()
            .gap(10)
            .child(note(this.speakerAt ? "No pending access requests." : "Loading pending requests…", t.muted))
            .child(
              h_flex()
                .justify_end()
                .child(btn("done", "Close", "default", () => closeOverlay(props().overlay))),
            ),
        );
      }
      const durations = card.durations?.length ? card.durations : ["30m", "1h", "2h", "1d"];
      const dur = this.durPick[card.id] ?? card.duration ?? durations[0]!;
      const rows = groupRequestItems(card.items);
      const matched = this.agents.find((a) => a.speakerAgentId === card.subject || a.pendingRequests.some((p) => p.id === card.id));
      const identity = [
        card.who.source,
        card.who.agent ? `${card.who.agent}${card.who.via ? ` [${card.who.via}]` : ""}` : card.who.via,
        matched ? shortModel(matched.model) : undefined,
      ]
        .filter(Boolean)
        .join(" · ");
      const held = card.subject ? this.grants.filter((g) => g.subject === card.subject) : [];
      const heldSummary = held
        .slice(0, 2)
        .map((g) => [g.label || g.item, g.scopeLabel, g.readOnly ? "Read only" : undefined, until(g.expiresAt)].filter(Boolean).join(" · "))
        .join("; ");
      const reminder =
        card.items.find((i) => i.warning)?.warning ||
        card.items.find((i) => i.risk)?.risk ||
        (card.items.some((i) => i.kind === "browser") ? "Signed-in browser access" : undefined);

      const pager =
        this.pending.length > 1
          ? [
              div()
                .text_size(11.5)
                .text_color(t.muted)
                .mr(4)
                .child(`${idx + 1} of ${this.pending.length}`),
              iconBtn("prev-req", "mods/workspace-chrome/chevron-left.svg", "Previous (←)", (_e, cx) => this.stepRequest(-1, cx)),
              iconBtn("next-req", "mods/workspace-chrome/chevron-right.svg", "Next (→)", (_e, cx) => this.stepRequest(1, cx)),
            ]
          : [];

      const badgeColors = (tier: GroupedRow["tier"]) =>
        tier === "sensitive"
          ? { bg: alpha(t.blocked, "22"), fg: t.blocked }
          : tier === "notable"
            ? { bg: t.selected, fg: t.accent }
            : { bg: alpha(t.working, "22"), fg: t.working };

      return frame(
        "Access request",
        pager,
        v_flex()
          .gap(11)
          .child(
            v_flex()
              .gap(2)
              .child(
                h_flex()
                  .justify_between()
                  .items_baseline()
                  .gap(8)
                  .child(div().text_size(17).font_semibold().truncate().child(card.who.label))
                  .child(div().text_size(12).text_color(t.dim).flex_none().child(ago(card.createdAt))),
              )
              .when(Boolean(identity), (el) => el.child(div().text_size(12).text_color(t.muted).truncate().child(identity))),
          )
          .child(
            div()
              .text_size(13)
              .text_color(card.reason ? t.foreground : t.dim)
              .child(card.reason ? `“${card.reason}”` : "No reason given"),
          )
          .when(held.length > 0, (el) =>
            el.child(
              h_flex()
                .gap(4)
                .text_size(12)
                .text_color(t.muted)
                .child(div().font_semibold().text_color(t.foreground).child("Current"))
                .child(
                  div()
                    .truncate()
                    .child(`· ${heldSummary}${held.length > 2 ? ` +${held.length - 2}` : ""}`),
                ),
            ),
          )
          .child(
            v_flex()
              .border_t(1)
              .border_b(1)
              .border_color(t.border)
              .children(
                rows.map((row, i) => {
                  const c = badgeColors(row.tier);
                  return h_flex()
                    .gap(9)
                    .py(7)
                    .items_center()
                    .when(i > 0, (el) => el.border_t(1).border_color(t.border))
                    .child(div().size(24).flex_none().flex().items_center().justify_center().rounded(7).bg(c.bg).text_color(c.fg).child(svg(row.icon).size(14)))
                    .child(div().w(108).flex_none().truncate().font_semibold().text_size(12.5).child(row.res))
                    .child(div().w(74).flex_none().truncate().text_size(12).text_color(t.foreground).child(row.op))
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .text_size(12)
                        .text_color(row.any ? t.blocked : t.muted)
                        .when(row.any, (el) => el.font_semibold())
                        .child(row.scope),
                    );
                }),
              ),
          )
          .when(Boolean(reminder), (el) =>
            el.child(
              div().px(10).py(6).rounded(4).border_l(2).border_color(t.blocked).bg(alpha(t.blocked, "1c")).text_size(12).text_color(t.blocked).child(reminder!),
            ),
          )
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .flex_wrap()
              .child(
                h_flex()
                  .gap(3)
                  .children(
                    durations.map((d) => {
                      const on = dur === d;
                      return div()
                        .id(`dur-${card.id}-${d}`)
                        .px(8)
                        .py(4)
                        .rounded(5)
                        .border_1()
                        .border_color(on ? t.accent : t.border)
                        .bg(on ? t.selected : t.surface)
                        .text_color(on ? t.foreground : t.muted)
                        .text_size(11.5)
                        .when(on, (el) => el.font_semibold())
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => {
                          this.durPick[card.id] = d;
                          cx.notify();
                        })
                        .child(d);
                    }),
                  ),
              )
              .child(div().flex_1())
              .when(Boolean(publicUrl || settings()?.url), (el) =>
                el.child(btn("req-web", "Web", "ghost", (_e, cx) => this.openWeb(cx, `?request=${card.id}#request-${card.id}`), "w")),
              )
              .child(btn("req-deny", "Deny", "default", this.deciding ? undefined : (_e, cx) => this.decide(cx, card, false, dur), "d"))
              .child(
                btn(
                  "req-allow",
                  dur === "permanent" ? "Allow permanently" : `Allow for ${dur}`,
                  "primary",
                  this.deciding ? undefined : (_e, cx) => this.decide(cx, card, true, dur),
                  "a",
                ),
              ),
          ),
      );
    }

    if (this.mode === "new") {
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
      const localBusy = Boolean(this.localModel?.inferencing || this.localModel?.lockReason);

      return frame(
        `New bottle agent${machine() ? ` · ${machine()}` : ""}`,
        [],
        v_flex()
          .gap(11)
          .when(this.loadingTemplates && !this.templates.length, (el) =>
            el.child(
              h_flex()
                .gap(6)
                .items_center()
                .text_color(t.muted)
                .child(svg("mods/workspace-chrome/spinner.svg").size(12).spin(900).text_color(t.working))
                .child("Loading templates…"),
            ),
          )
          .when(Boolean(this.startNote), (el) =>
            el.child(note(this.startNote!, t.blocked)).child(h_flex().child(btn("retry", "Retry", "default", (_e, cx) => this.loadTemplates(cx)))),
          )
          .when(this.templates.length > 0, (el) =>
            el
              .child(
                v_flex()
                  .gap(4)
                  .child(
                    labeled(
                      "Template",
                      undefined,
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
                  .when(Boolean(tpl), (box) =>
                    box
                      .child(note(tpl!.label, t.dim))
                      .when(Boolean(tpl!.scheduleText || tpl!.mode === "resume"), (b) =>
                        b.child(
                          note(
                            [tpl!.scheduleText && `${tpl!.scheduleText}, next in ${until(tpl!.nextRun ?? null) || "?"}`, tpl!.mode === "resume" && "resume"]
                              .filter(Boolean)
                              .join(" · "),
                            t.dim,
                          ),
                        ),
                      )
                      .when(Boolean(tpl!.file), (b) => b.child(h_flex().child(btn("edit-tpl", "Edit", "default", (_e, cx) => this.editTemplate(cx, tpl!)))))
                      .when(Boolean(tpl!.extensions?.length), (b) => b.child(note(`Extensions: ${tpl!.extensions!.join(", ")}`, t.dim))),
                  ),
              )
              .when(endpoints.length > 1, (box) =>
                box.child(
                  labeled(
                    "Endpoint",
                    undefined,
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
                v_flex()
                  .gap(4)
                  .child(
                    labeled(
                      "Model",
                      localBusy ? "· local server busy" : undefined,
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
                  .when(Boolean(model), (box) =>
                    box.child(
                      note(
                        `${model!.label}${!model!.up ? " · server down" : !allowed(model!) ? ` · locked to ${this.localModel?.active} (${this.localModel?.lockReason})` : ""}`,
                        allowed(model!) ? t.dim : t.blocked,
                      ),
                    ),
                  ),
              ),
          )
          .child(labeled("Task", undefined, Textarea.new(this.prompt).h(70).px(9).rounded(7).border_1().border_color(t.input).bg(t.surface)))
          .child(labeled("Extra folders", "(optional, read-only unless :rw)", field(this.folders)))
          .child(labeled("Compact at (tokens)", "(optional)", field(this.compactAt)))
          .child(
            h_flex()
              .justify_end()
              .gap(8)
              .pt(2)
              .child(btn("cancel-new", "Cancel", "default", () => closeOverlay(props().overlay)))
              .child(btn("start", this.launching ? "Starting…" : "Start agent", "primary", this.launching ? undefined : go)),
          ),
      );
    }

    // mode === "config"
    const health = this.healthSummary(t);
    const signedOut = ready && !canDecide;
    const healthRow = (dotColor: Color, spin: boolean, title: string, detail: string) =>
      h_flex()
        .gap(6)
        .items_center()
        .text_size(12)
        .text_color(t.muted)
        .child(spin ? svg("mods/workspace-chrome/spinner.svg").size(10).spin(900).text_color(dotColor) : div().size(7).rounded(99).bg(dotColor).flex_none())
        .child(div().font_semibold().text_color(t.foreground).child(title))
        .child(div().truncate().child(`· ${detail}`));

    return frame(
      "Speaker connections",
      [],
      v_flex()
        .gap(11)
        .child(
          v_flex()
            .gap(5)
            .px(10)
            .py(8)
            .rounded(7)
            .border_1()
            .border_color(t.border)
            .bg(t.surface)
            .child(healthRow(health.speakerColor, false, "Speaker", health.speakerText))
            .child(healthRow(health.vmColor, false, machine() ? `VM host · ${machine()}` : "VM host", health.vmText))
            .when(Boolean(health.lm), (el) =>
              el.child(
                healthRow(
                  health.lmColor,
                  health.lmSpin,
                  health.lm!.upstream ? `Inference · ${health.lm!.upstream}` : "Inference",
                  `${health.lmLabel} (${health.lmState})`,
                ),
              ),
            )
            .when(Boolean(health.lm?.lockReason), (el) => el.child(note(`Locked · ${health.lm!.lockReason}`, t.dim))),
        )
        .when(signedOut, (el) =>
          el.child(
            labeled(
              "Sign in",
              undefined,
              h_flex()
                .gap(6)
                .items_center()
                .child(div().flex_1().child(field(this.password)))
                .child(
                  btn("reveal", this.revealed ? "Hide" : "Show", "default", (_e, cx) => {
                    this.reveal(!this.revealed);
                    cx.notify();
                  }),
                )
                .child(btn("signin", this.signingIn ? "Signing in…" : "Sign in", "primary", this.signingIn ? undefined : (_e, cx) => this.signIn(cx))),
            ),
          ),
        )
        .child(labeled("Speaker URL", undefined, field(this.urlInput)))
        .child(labeled("Bottle machine", "(from hc machine ls; empty = local)", field(this.machineInput)))
        .child(labeled("Bottle URL", "(optional override)", field(this.bottleInput)))
        .child(
          h_flex()
            .justify_end()
            .gap(8)
            .pt(2)
            .child(btn("cancel-cfg", "Cancel", "default", () => closeOverlay(props().overlay)))
            .child(btn("save", "Save", "primary", (_e, cx) => this.save(cx))),
        ),
    );
  }

  renderSide(t: Record<string, Color>, cx: ViewContext, ready: boolean) {
    const on = Boolean(this.active());
    const rev = (shared("speaker.rev") as number | undefined) ?? 0;
    if ((on && !this.wasActive) || rev !== this.lastRev) {
      this.lastRev = rev;
      this.refresh(cx);
    }
    this.wasActive = on;

    const waiting = token ? this.pending.length : 0;
    if (waiting !== this.badge) setBadge?.(waiting ? String(waiting) : null);
    this.badge = waiting;

    const activeReq = shared("speaker.activeReq") as string | null | undefined;
    const toastMsg = (shared("speaker.toast") as string | undefined) || this.sidebarMsg;
    const liveTerms = terminals();
    const attachedTerm = (id: string) => liveTerms.find((term) => term.name === `pi-${id}`);
    const notice = !ready ? "Set up Speaker" : !token ? "Sign in to Speaker" : this.speakerErr ? "Speaker unreachable" : undefined;
    const health = this.healthSummary(t);

    const iconBtn = (id: string, content: AnyElement | string, title: string, onClick: (_e: unknown, cx: ViewContext) => void, size = 22) =>
      div()
        .id(id)
        .size(size)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .text_color(t.muted)
        .cursor_pointer()
        .tooltip(title)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stop)
        .on_click(onClick)
        .child(content);

    const smBtn = (id: string, label: string, variant: "primary" | "danger" | "ghost", onClick: (_e: unknown, cx: ViewContext) => void) =>
      Button.new(id)
        .flex()
        .items_center()
        .h(22)
        .px(8)
        .rounded(5)
        .border_1()
        .border_color(variant === "primary" ? t.solid : variant === "danger" ? alpha(t.blocked, "66") : alpha(t.border, "00"))
        .bg(variant === "primary" ? t.solid : alpha(t.background, "00"))
        .text_color(variant === "primary" ? t.solid_foreground : variant === "danger" ? t.blocked : t.muted)
        .text_size(11)
        .cursor_pointer()
        .hover((s) => (variant === "ghost" ? s.bg(t.hover).text_color(t.foreground) : s.opacity(0.88)))
        .on_mouse_down("left", stop)
        .on_click(onClick)
        .child(label);

    return v_flex()
      .size_full()
      .min_h(0)
      .text_size(12.5)
      .child(
        // Sidebar header
        h_flex()
          .h(30)
          .flex_none()
          .mx(8)
          .mt(6)
          .px(4)
          .gap(4)
          .items_center()
          .justify_between()
          .child(
            h_flex()
              .gap(5)
              .items_center()
              .child(svg("mods/speaker/key-round.svg").size(13).text_color(t.accent).flex_none())
              .child(div().text_size(11.5).font_semibold().text_color(t.muted).child("SPEAKER"))
              .when(Boolean(publicUrl || settings()?.url), (el) =>
                el.child(iconBtn("side-web", div().text_size(11.5).child("↗"), "Open Speaker web", (_e, cx) => this.openWeb(cx), 18)),
              )
              .when(waiting > 0, (el) =>
                el.child(
                  div()
                    .px(6)
                    .py(1)
                    .rounded(99)
                    .border_1()
                    .border_color(alpha(t.blocked, "66"))
                    .bg(alpha(t.blocked, "20"))
                    .text_size(11)
                    .font_semibold()
                    .text_color(t.blocked)
                    .child(String(waiting)),
                ),
              ),
          )
          .child(
            h_flex()
              .gap(2)
              .items_center()
              .child(iconBtn("side-new", svg("mods/workspace-chrome/plus.svg").size(14), "New bottle agent", () => openPopup("new")))
              .child(iconBtn("side-cfg", svg("mods/workspace-chrome/settings.svg").size(13), "Connections & sign-in", () => openPopup("config"))),
          ),
      )
      .child(
        // Scrollable waiting cards + running bottle agents
        v_flex()
          .id("speaker-list")
          .flex_1()
          .min_h(0)
          .px(8)
          .gap(2)
          .overflow_y_scrollbar()
          .mode("hover")
          .when(token !== undefined && this.pending.length > 0, (el) =>
            el.children(
              this.pending.map((r) => {
                const isActive = activeReq === r.id;
                return h_flex()
                  .id(`wait-${r.id}`)
                  .my(2)
                  .rounded(8)
                  .overflow_hidden()
                  .border_1()
                  .border_color(isActive ? t.accent : alpha(t.blocked, "55"))
                  .bg(alpha(t.blocked, "1c"))
                  .cursor_pointer()
                  .hover((s) => s.bg(alpha(t.blocked, "29")))
                  .on_click(() => openPopup("approve", { reqId: r.id }))
                  .child(div().w(3).flex_none().bg(t.blocked))
                  .child(
                    v_flex()
                      .flex_1()
                      .min_w(0)
                      .px(8)
                      .py(6)
                      .gap(2)
                      .child(
                        h_flex()
                          .justify_between()
                          .items_center()
                          .gap(6)
                          .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(12.5).text_color(t.foreground).child(r.who.label))
                          .child(
                            div()
                              .flex_none()
                              .text_size(11)
                              .font_semibold()
                              .text_color(t.blocked)
                              .child(`${since(r.createdAt)} ›`),
                          ),
                      )
                      .child(
                        div()
                          .truncate()
                          .text_size(11.5)
                          .text_color(t.blocked)
                          .child(`Wants ${wantsSummary(r)}`),
                      ),
                  );
              }),
            ),
          )
          .children(
            this.agents.flatMap((a) => {
              const term = attachedTerm(a.id);
              const attached = Boolean(term);
              const waits = a.pendingRequests.length > 0;
              const dotColor = a.state === "running" ? t.working : attached ? t.done : t.dim;
              const stateLabel = waits ? "waiting" : attached ? a.state : "detached";
              const rows: AnyElement[] = [
                h_flex()
                  .id(`agent-${a.id}`)
                  .h(28)
                  .px(7)
                  .gap(7)
                  .rounded(7)
                  .flex_none()
                  .items_center()
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_hover((hovered, cx) => {
                    this.hoveredAgent = hovered ? a.id : this.hoveredAgent === a.id ? undefined : this.hoveredAgent;
                    cx.notify();
                  })
                  .on_click((_e, cx) => {
                    this.confirmStopId = undefined;
                    if (term) {
                      this.confirmAttachId = undefined;
                      run("pane.focus", { terminal: term.address });
                    } else {
                      this.confirmAttachId = this.confirmAttachId === a.id ? undefined : a.id;
                    }
                    cx.notify();
                  })
                  .child(div().size(7).rounded(99).bg(dotColor).flex_none())
                  .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(this.nameOf(a)))
                  .child(
                    div()
                      .flex_none()
                      .text_size(11)
                      .text_color(waits ? t.blocked : t.dim)
                      .child(`${stateLabel} · ${since(a.startedAt)}`),
                  )
                  .when(this.hoveredAgent === a.id || this.confirmStopId === a.id, (el) =>
                    el.child(
                      iconBtn(
                        `ask-stop-${a.id}`,
                        svg("mods/workspace-chrome/x.svg").size(12),
                        "Stop agent",
                        (_e, cx) => {
                          this.confirmAttachId = undefined;
                          this.confirmStopId = this.confirmStopId === a.id ? undefined : a.id;
                          cx.notify();
                        },
                        18,
                      ),
                    ),
                  ),
              ];
              if (this.confirmAttachId === a.id) {
                rows.push(
                  h_flex()
                    .id(`confirm-attach-${a.id}`)
                    .pl(18)
                    .pr(7)
                    .py(5)
                    .mb(2)
                    .rounded(7)
                    .bg(t.surface)
                    .items_center()
                    .justify_between()
                    .gap(6)
                    .child(div().text_size(11.5).text_color(t.muted).child("Attach terminal?"))
                    .child(
                      h_flex()
                        .gap(4)
                        .child(smBtn(`do-attach-${a.id}`, "Attach", "primary", (_e, cx) => this.attachAgent(cx, a)))
                        .child(
                          smBtn(`cancel-attach-${a.id}`, "Cancel", "ghost", (_e, cx) => {
                            this.confirmAttachId = undefined;
                            cx.notify();
                          }),
                        ),
                    ),
                );
              }
              if (this.confirmStopId === a.id) {
                rows.push(
                  h_flex()
                    .id(`confirm-stop-${a.id}`)
                    .pl(18)
                    .pr(7)
                    .py(5)
                    .mb(2)
                    .rounded(7)
                    .bg(t.surface)
                    .items_center()
                    .justify_between()
                    .gap(6)
                    .child(div().text_size(11.5).text_color(t.muted).child("Stop & archive?"))
                    .child(
                      h_flex()
                        .gap(4)
                        .child(smBtn(`do-stop-${a.id}`, "Stop", "danger", (_e, cx) => this.stopAgent(cx, a)))
                        .child(
                          smBtn(`cancel-stop-${a.id}`, "Keep", "ghost", (_e, cx) => {
                            this.confirmStopId = undefined;
                            cx.notify();
                          }),
                        ),
                    ),
                );
              }
              return rows;
            }),
          )
          .when(Boolean(toastMsg), (el) =>
            el.child(
              div()
                .id("side-toast")
                .my(4)
                .px(8)
                .py(5)
                .rounded(7)
                .bg(t.selected)
                .text_size(11.5)
                .text_color(t.accent)
                .cursor_pointer()
                .on_click((_e, cx) => {
                  this.sidebarMsg = undefined;
                  setShared("speaker.toast", undefined);
                  cx.notify();
                })
                .child(toastMsg!),
            ),
          ),
      )
      .when(Boolean(notice), (el) =>
        el.child(
          h_flex()
            .id("speaker-notice")
            .h(28)
            .mx(8)
            .px(8)
            .gap(4)
            .flex_none()
            .items_center()
            .rounded(7)
            .cursor_pointer()
            .text_size(12)
            .text_color(t.blocked)
            .hover((s) => s.bg(t.hover))
            .on_click(() => openPopup("config"))
            .child(div().flex_1().min_w(0).truncate().child(notice!))
            .child(svg("mods/workspace-chrome/chevron-right.svg").size(11)),
        ),
      )
      .child(
        // 1-line health footer
        h_flex()
          .id("speaker-health")
          .flex_none()
          .mt(4)
          .px(10)
          .py(7)
          .gap(10)
          .items_center()
          .border_t(1)
          .border_color(t.border)
          .text_size(11)
          .text_color(t.dim)
          .cursor_pointer()
          .tooltip(health.tip)
          .hover((s) => s.bg(t.hover).text_color(t.muted))
          .on_click(() => openPopup("config"))
          .child(h_flex().gap(4).items_center().child(div().size(6).rounded(99).bg(health.speakerColor)).child("Speaker"))
          .child(h_flex().gap(4).items_center().child(div().size(6).rounded(99).bg(health.vmColor)).child("VM host"))
          .when(Boolean(health.lm), (el) =>
            el.child(
              h_flex()
                .gap(4)
                .items_center()
                .min_w(0)
                .child(
                  health.lmSpin
                    ? svg("mods/workspace-chrome/spinner.svg").size(9).spin(900).text_color(health.lmColor)
                    : div().size(6).rounded(99).bg(health.lmColor),
                )
                .child(div().truncate().child(health.lmLabel)),
            ),
          ),
      );
  }
}
