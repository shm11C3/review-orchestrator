# Security policy

review-orchestrator runs with access to your repositories, and the self-hosted App holds
your GitHub App key and LLM API keys. Please report vulnerabilities privately.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: **Security → Report a vulnerability** on
[shm11C3/review-orchestrator](https://github.com/shm11C3/review-orchestrator/security).
Do not open a public issue for a vulnerability.

Include what an attacker can do, the affected version or commit, and steps to reproduce.

## Scope

Especially relevant are ways to:

- make a pull request receive a lower risk level, skip a required review, or pass the
  `review-gate` check without the approvals the policy requires (including through
  prompt injection);
- forge an approval, or make the Approve button or bot approval count when it should not;
- read or leak tokens, API keys or private repository content;
- get code from a pull request executed by the Action or the server.

The project is a prototype and has no released versions yet; fixes go to `main`.
