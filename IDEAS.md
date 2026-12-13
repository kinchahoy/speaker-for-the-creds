# Ideas and design changes

_AI-drafted_

None of this is built. The READMEs describe what runs today. Removed design docs are in git history (tag `pre-docs-cleanup-2026-12-13`).

## Access and approvals

- **Delegated subagent grants.** A parent agent mints a narrower child token with no new card (`POST /_speaker/delegate`): child grants are covered by the parent's, take from its call budget, refund on exit, and end with it (`grant:ended` is the cascade point). Finding: inside the parent's VM the child token is no boundary, since both share a guest, so a real one needs a VM per child. It also lets access start without a card, so it needs the owner's yes.
- **Single-call approvals.** Approve one concrete write or diff on the card, not a time window, for high-risk actions.
- **Standing launch approvals.** One card covers the next N identical launches of a template (same host, items, duration), with the remaining count and revocation under Hosts.
- **Fewer re-approvals after restarts.** Keep approved hosts and narrow recurring profiles in the encrypted store, valid again only once the owner signs in.
- **Stuck launch.** A request expires after 2 hours; an agent whose launch card expired should ask again or end, not wait in `awaiting-grant`.
- **Agent questions on the approval surface.** Mid-run questions from unattended agents in the same `/admin` inbox and Web Push.
- **One address for every call.** Agents put a speaker session address in front of the service's real URL, with no enrol script, token file or resource names.

## Browser sign-in and handoff

Today an agent can use a browser site as soon as it is open and granted. Proposed:

- A fresh profile starts in **private sign-in**: no agent commands, DOM or screenshots until the owner picks **Share this session** (agent and time shown). **Pause access** returns to private, draining agent work first. Keep this state on the server so a stale card cannot skip it.
- The owner pastes from their own password manager into the focused field. Speaker checks the top-level HTTPS origin against listed login origins and refuses after navigation, focus change or a cross-origin frame. Pasted values never reach arguments, logs, recordings or the store.
- Later, a one-time, short-lived invitation so another account holder can sign in from their device, with no access to `/admin`.
- Verify with a test login: nothing visible before handoff, access lost on pause or revoke, no pasted values in records, paste refused on another origin.

## Running agents

- **Spend.** OpenTelemetry (`gen_ai.*`) reporting from bottle's model door, dollar caps beside the request and token caps, and an activity export.
- **Long private-data jobs** (index notes, classify photos): a sealed, local-model template with a resumable cursor, small batches and idempotent output, since the model server can freeze or sleep mid-job.
- **Mail and calendar.** Calendar by secret iCal URL is the easy part. Mail carries untrusted text and sign-in codes, so it wants a sealed reader.

## Deployment

- **Local shares without `sshd`.** Speaker runs `sftp-server` itself behind the same per-operation filter; the target list shows each target's reach.
- **Full split of the guest image.** uv and Python (1.1 GB), Chromium (0.7 GB), mise tools (0.6 GB) and Pi as separate read-only mounts, leaving about 1.3 GB. Cost: no `uv pip install`, `mise use -g` or `npm -g` without a writable overlay.
- **Prebuilt guest image** to pull, removing the Docker build and about 10 GiB of disk. It breaks "bottle never pulls".
- **A low-security bottle** in containers (optionally gVisor) instead of micro-VMs: lighter, but needs the Docker socket or a root-equivalent helper, shares the kernel, and needs `--network none` plus socket mounts. Not planned.

## A better local model on a 16 GB Mac

Research only, 2026-12-03; speeds are estimates, never measured there. Qwen4-35B-A3B at 3-4 bit should fit beside one VM because only about 4-5 GB must stay resident: `UD-IQ3_XXS` (`UD-IQ4_XS` for quality) with `--cpu-moe -ot per_layer_token_embd=CPU --lazy-mode on -b 4096 -ub 4096 -np 1 -c 32768`, q8_0 KV cache (q4_0 hurts tool calls), and `contextWindow` set in bottle's config. Needs llama.cpp b12969 or later and about 30 GB of disk. Expect 5-12 tok/s and a slow first prompt; pinning experts on the GPU (`--fit`, a raised wired limit) starves the VM. Fallback: Qwen3.5-9B. The README's tested command uses a smaller quant.
