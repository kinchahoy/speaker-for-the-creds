# Ideas and design changes

The READMEs describe what runs today. The owner has raised [one-off approvals](#one-action-or-a-grant) and [browser sign-in](#browser-sign-in-and-handoff). The proposed designs are still open. Older notes have mixed authorship. [Agent-generated suggestions](#agent-generated-suggestions) are separate from the owner's requests.

## Access and approvals

- **Delegated subagent grants.** A parent agent creates a narrower child token with no new card (`POST /_speaker/delegate`): the parent's grants cover the child's, which draw on its call budget, refund it on exit, and end with it (`grant:ended` is the cascade point). Finding: inside the parent's VM the child token restricts nothing, since both share a guest, so a real boundary needs a VM per child. It also lets access start without a card, so building it needs the owner's approval.
- **Agent questions on the approval surface.** Mid-run questions from unattended agents in the same `/admin` inbox and Web Push.
- **One address for every call.** Agents put a speaker session address in front of the service's real URL, with no enrol script, token file or resource names.

## One action or a grant?

Start with one write that Speaker can hold and show in full. For example, an agent has already submitted “Post this comment on issue 42.” The owner sees the destination and comment. **Approve once** sends that exact request and leaves no permission for a second call. If the caller disconnects before approval, discard the request. A later attempt needs fresh approval.

An agent asking in advance for permission to triage a repository has supplied no comment to inspect. Show the existing grant card with its scope and duration. Speaker can tell which request it has without inferring intent from the agent's explanation.

Open question for the owner. Should a held request ever offer a broader grant? Start with one decision per card. Revisit only if repeated one-off approvals interrupt real work. A one-call budget alone cannot bind a grant to the comment shown.

## Browser sign-in and handoff

[Saved logins](speaker/README.md#save-a-login-and-share-one-session) now use a private browser until the owner selects one grant.

- Can a dedicated password manager vault supply the selected login through the same provider? Keep the vault token outside the browser and Bottle.
- Would private sign-in also help owners who prefer manual entry? Today every agent with a site grant can see a manual session. Once an agent has controlled a page, start a fresh session before entering another password.
- Could another account holder complete one sign-in through an expiring invitation without access to the admin page?

## Running agents

- **Spend.** OpenTelemetry (`gen_ai.*`) reporting from bottle's model door, dollar caps beside the request and token caps, and an activity export.
- **Long private-data jobs** (index notes, classify photos): a sealed, local-model template with a resumable cursor, small batches and idempotent output, since the model server can freeze or sleep mid-job.
- **Mail and calendar.** Calendar access through a secret iCal URL is the easy part. Mail contains untrusted text and sign-in codes, so it needs a reader agent with no network access.

### Forward an email to Life

The owner forwards selected messages from Gmail to `life@example.com`, optionally adding a note above the quoted message. Life gets no Gmail access and needs no Google OAuth setup. For example, when the owner forwards an appointment change, Life updates the date on the existing reminder.

1. Route that address on a spare domain to a Cloudflare Email Worker. Accept only authenticated mail from the owner's approved addresses. Cloudflare can see incoming mail, so the Worker encrypts each message with the home server's public key before storing it in a private R2 bucket.
2. The home server polls the bucket, saves each message locally, deletes the remote copy and wakes Life. Keep the private key and Cloudflare credentials on the host. Set an expiry for uncollected messages.
3. A local reader with no network access extracts the relevant facts. Treat forwarded text and attachments as untrusted data. Life uses its existing Speaker grant to create or update Apple Reminders through Home Assistant. Track message IDs to avoid processing a delivery twice.

Start with incoming mail only. If the intended change is unclear, Life asks through Reminders.

### What Life could do in Reminders

Use Apple Reminders as the owner's task list. Consult Obsidian for background when useful. Try follow-ups and preparation first.

- **Follow up.** The owner forwards a sent email with “Chase this in a week.” Life sets a reminder and updates it if the owner forwards a reply. Life cannot see replies left in Gmail.
- **Prepare ahead.** If an appointment requires paperwork, Life adds a reminder early enough to gather it. When the appointment moves, Life adjusts the preparation date too.
- **Track what’s outstanding.** Keep one reminder per delivery, refund or application. Update it with the latest status and the next date worth checking.
- **Extract document details.** Pull the purchase date, amount, reference number and warranty deadline from a forwarded receipt into the relevant reminder.
- **Delegate research.** The owner adds “Compare these quotes” above a forwarded message. Life puts the comparison and any missing details in the reminder’s notes.
- **Review weekly.** Flag stale commitments or likely duplicates only when the owner has a decision to make. Ask before merging or dropping tasks.

### Wake Bottle agents on events

Could new mail, a file arriving, a webhook or a Home Assistant event all start a run through the same Bottle interface? Start with mail. The host maps each source to an agent chosen by the owner. An event can wake that agent but cannot change its instructions or grants. Keep scheduled runs for work that depends on time, such as follow-ups.

## Deployment

- **Local shares without `sshd`.** Speaker would run `sftp-server` itself, behind the same check on every file operation, and the target list would show what each target can access.
- **Full split of the guest image.** uv and Python (1.1 GB), Chromium (0.7 GB), mise tools (0.6 GB) and Pi as separate read-only mounts, leaving about 1.3 GB. Cost: no `uv pip install`, `mise use -g` or `npm -g` without a writable overlay.
- **A low-security bottle** in containers (optionally gVisor) instead of micro-VMs: lighter, but needs the Docker socket or a root-equivalent helper, shares the kernel, and needs `--network none` plus socket mounts. Not planned.

## Agent-generated suggestions

These are proposals for discussion. None is approved for implementation.

- **Show what changed on a repeat request.** If an agent that previously read one repository asks to write to all repositories, put “Read → write · one repository → all repositories” above the full request. Keep the full scope visible for approval.
- **Flag access that expires before the next run.** If the morning brief runs at 07:30 and its model grant ends at 07:00, show that on the agent card the night before. Use the existing Extend button. Never renew automatically.
- **Let the owner test a rule without sending a request.** In Setup, try a sample method and path against a resource. Show which rule matched and whether the agent would need approval. If the decision needs a request body, say which field is missing.
- **Compare two runs.** Use the file hashes Bottle already records to list added, changed and removed outputs. For a weekly report, the owner could open just the changed files without reading either transcript.
