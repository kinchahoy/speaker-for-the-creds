# Security Policy

<sub>AI-written</sub>

## Reporting a Vulnerability

Please report security vulnerabilities privately via [GitHub Security Advisories](https://github.com/kinchahoy/speaker-for-the-creds/security/advisories/new) rather than opening a public issue. Include reproduction steps and the affected component (`speaker`, `bottle`, or `herdr/mods/speaker`).

## Security Model & Scope

Speaker and Bottle are designed for supervised use by a single owner on a private network (or behind HTTPS with `ENROLL_TOKEN` set). See [speaker/README.md](speaker/README.md#security-model-and-design) for the full threat model, including:

- **In scope:** credential exfiltration from `speaker` vault/proxy, scope bypass on HTTP/MCP/SSH/SFTP/Browser grants, cross-origin/CSRF/session bypass on `/admin`, token-binding bypass, and sandbox egress escape in `bottle`.
- **Known limits:** Speaker bounds *when* and *where* an agent may act, not *what* it does inside an active grant. Combining untrusted web content with private read/write grants still leaves prompt injection and data exfiltration open.
