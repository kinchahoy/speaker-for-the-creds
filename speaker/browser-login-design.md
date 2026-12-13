# Share a signed-in browser

<sub>AI-written design proposal. **Not built** as of 2026-12-13: the current live view has none of the private sign-in or sharing steps below.</sub>

An account holder signs in to a fresh browser that Speaker controls. The owner then shares that browser with the requesting agent for a set time. The account holder keeps the password in their own password manager. Speaker keeps the temporary session, and the agent gets the same browser controls it gets today.

## What the owner sees

1. An agent asks for **Use the browser on Example**. The request card shows the reason, site, and duration. The owner selects **Sign in to Example**.
2. Speaker opens the live browser in **Private sign-in** mode. The toolbar shows the current website from the browser itself. The owner copies the username and password from their password manager and pastes them into the website. On a phone, **Paste into focused field** gives the owner a normal text control that works with the device paste menu. The account holder completes any second-factor step in the live view.
3. Once the signed-in page is visible, the owner chooses **Share this session**. The button shows which agent will get access and for how long. The account can have a short label such as **Household account** so the owner can recognize it in the approval and activity views.
4. **Pause access** puts the site back into private sign-in before the owner can paste again. **End session** closes the browser and clears its profile. Reaching the last grant's expiry ends access and closes the browser.

If the agent reaches a sign-in screen again, it asks the owner to reopen the private view. The agent never needs the username, password, or second-factor code in a prompt.

## Why start here

Speaker already has a live view and a separate browser broker. The missing piece is an explicit handoff. In the current browser lifecycle, a site becomes available once the browser opens and an agent holds a grant. Add a private sign-in phase before access starts, with a single owner action to approve and hand over the session. Keep that phase on the server so a stale card or a direct request cannot skip it. [Browser sessions](browser.ts) · [Approval engine](engine.ts)

A password manager on the owner's phone or laptop sees Speaker's page. Its automatic website filling works on the matching website in the local browser. Copy and paste works with existing password managers and avoids syncing the whole vault into the broker. Display the broker's actual origin before enabling paste. [1Password autofill security](https://support.1password.com/browser-autofill-security/) · [OWASP authentication guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html)

## What the handoff must enforce

- **Private first.** A fresh browser profile starts in private sign-in. Agent commands, DOM results, and screenshots are unavailable until the owner shares it. Pausing blocks agent commands and drains or cancels in-flight agent work before opening the input channel. An owner sign-in view and an agent command channel cannot use the same browser at the same time.
- **Paste into the actual sign-in page.** The owner selects a field in the live view, then pastes. Speaker checks the top-level HTTPS origin against the site's explicit login origins. The broker rejects paste after a navigation or focus change, or if focus is in a frame on another origin. The owner uses the visible website to check the intended account and submits the form themselves. Sites with a separate sign-in domain need the owner to list that exact origin.
- **Keep secrets in transit only.** Require HTTPS for the owner page and an authenticated local or encrypted connection to the broker. Send paste as a dedicated owner input message, with the existing same-origin WebSocket check. Keep the value out of command arguments, logs, screen recordings, URLs, the agent catalog, and the vault. Clear the paste control after sending. Activity records the site, request, actor, and handoff result. [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)
- **Share the account's reach explicitly.** The agent can use the signed-in account through the site's permitted browser commands. Give it an account with only the permissions that task needs. Ending the local session clears local browser access. The website controls its own sessions and any actions already taken.

## When someone else owns the account

Start with the owner's sign-in flow. If another person needs to sign in from their own device, add **Invite someone to sign in** to the same private phase. The invitation opens a limited sign-in view for one browser and one request. It gives no access to the owner console, vault, or approval controls. Send the invitation directly to the intended account holder. It works once, expires after a short window, and can be canceled. The owner still reviews the site and chooses **Share this session**. Until that feature exists, the account holder can use the owner's live view with the owner present.

## First verification

Use one test website with a login form. Open the request on a phone-sized view, paste test credentials, and finish sign-in. Confirm the agent cannot see or use the browser before handoff, can complete a task after handoff, and loses access on pause or revoke. Check that activity and command records contain no pasted values. Rerun the same flow with the page redirected to a different origin and confirm that paste is refused.
