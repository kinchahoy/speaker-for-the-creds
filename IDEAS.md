# Ideas and design changes

_AI-drafted_

The READMEs describe what runs today. This file collects proposals and open questions. Removed design docs are in git history (tag `pre-docs-cleanup-2026-12-13`).

## Access and approvals

- **Delegated subagent grants.** A parent agent creates a narrower child token with no new card (`POST /_speaker/delegate`): the parent's grants cover the child's, which draw on its call budget, refund it on exit, and end with it (`grant:ended` is the cascade point). Finding: inside the parent's VM the child token restricts nothing, since both share a guest, so a real boundary needs a VM per child. It also lets access start without a card, so building it needs the owner's approval.
- **Fewer re-approvals after restarts.** Keep approved hosts and narrow, recurring sets of grants in the encrypted store. They become valid again only after the owner signs in.
- **Agent questions on the approval surface.** Mid-run questions from unattended agents in the same `/admin` inbox and Web Push.
- **One address for every call.** Agents put a speaker session address in front of the service's real URL, with no enrol script, token file or resource names.

## One action or a grant?

Start with one write that Speaker can hold and show in full. For example, an agent has already submitted “Post this comment on issue 42.” The owner sees the destination and comment. **Approve once** sends that exact request and leaves no permission for a second call. If the caller disconnects before approval, discard the request. A later attempt needs fresh approval.

An agent asking in advance for permission to triage a repository has supplied no comment to inspect. Show the existing grant card with its scope and duration. Speaker can tell which request it has without inferring intent from the agent's explanation.

Open question for the owner. Should a held request ever offer a broader grant? Start with one decision per card. Revisit only if repeated one-off approvals interrupt real work. A one-call budget alone cannot bind a grant to the comment shown.

## Browser sign-in and handoff

[Saved logins](speaker/README.md#save-a-login-and-share-one-session) now use a private browser until the owner selects one grant. Questions for a later iteration follow.

- Can a dedicated password manager vault supply the selected login through the same provider? Keep the vault token outside the browser and Bottle.
- Would private sign-in also help owners who prefer manual entry? Today manual sessions are shared by agents with a site grant.
- Could another account holder complete one sign-in through an expiring invitation without access to the admin page?

## Running agents

- **Spend.** OpenTelemetry (`gen_ai.*`) reporting from bottle's model door, dollar caps beside the request and token caps, and an activity export.
- **Long private-data jobs** (index notes, classify photos): a sealed, local-model template with a resumable cursor, small batches and idempotent output, since the model server can freeze or sleep mid-job.
- **Mail and calendar.** Calendar access through a secret iCal URL is the easy part. Mail contains untrusted text and sign-in codes, so it needs a reader agent with no network access.

## Deployment

- **Local shares without `sshd`.** Speaker would run `sftp-server` itself, behind the same check on every file operation, and the target list would show what each target can access.
- **Full split of the guest image.** uv and Python (1.1 GB), Chromium (0.7 GB), mise tools (0.6 GB) and Pi as separate read-only mounts, leaving about 1.3 GB. Cost: no `uv pip install`, `mise use -g` or `npm -g` without a writable overlay.
- **A low-security bottle** in containers (optionally gVisor) instead of micro-VMs: lighter, but needs the Docker socket or a root-equivalent helper, shares the kernel, and needs `--network none` plus socket mounts. Not planned.

## A better local model on a 16 GB Mac

Research only, 2026-12-03; speeds are estimates, never measured there. Qwen4-35B-A3B at 3-4 bit should fit beside one VM because only about 4-5 GB must stay resident: `UD-IQ3_XXS` (`UD-IQ4_XS` for quality) with `--cpu-moe -ot per_layer_token_embd=CPU --lazy-mode on -b 4096 -ub 4096 -np 1 -c 32768`, q8_0 KV cache (q4_0 hurts tool calls), and `contextWindow` set in bottle's config. Needs llama.cpp b12969 or later and about 30 GB of disk. Expect 5-12 tok/s and a slow first prompt; pinning experts on the GPU (`--fit`, a raised wired limit) starves the VM. Fallback: Qwen3.5-9B. The README's tested command uses a smaller quant.
