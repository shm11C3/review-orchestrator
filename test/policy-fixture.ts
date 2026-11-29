import { loadPolicy } from "../src/policy/load.js";

export const POLICY_YAML = `
version: 1
mode: enforce
default_level: L2
paths:
  docs_paths: ["**/*.md", "docs/**"]
  test_paths: ["**/tests/**", "**/*.test.ts"]
  lockfiles: ["Cargo.lock", "package-lock.json"]
rules:
  - name: docs
    paths: ["**/*.md", "docs/**"]
    level: L0
  - name: ui
    paths: ["src/components/**"]
    level: L1
  - name: deps
    paths: ["Cargo.lock", "package-lock.json", "package.json"]
    level: L2
  - name: api-core
    paths: ["apps/api/src/**"]
    level: L3
    floor: L2
  - name: release
    paths: [".github/workflows/**"]
    level: L4
    floor: L4
    require_human: true
strategies:
  L0: { type: skip }
  L1: { type: review, reviewers: [self] }
  L2: { type: cascade, reviewers: [self, coderabbit], escalate_on: { min_severity: high } }
  L3: { type: review, reviewers: [coderabbit], fallback: self }
  L4: { type: review, reviewers: [coderabbit], fallback: self, require_human: true }
triage:
  adapter: openai-compatible
  base_url: https://llm.example.test/v1
  model: tiny
  api_key_secret: TRIAGE_API_KEY
reviewers:
  self:
    adapter: anthropic
    model: claude-opus-5-5
  coderabbit:
    adapter: coderabbit
    budget: { max_per_head: 1, debounce_seconds: 0 }
  humans:
    adapter: human
    maintainers: ["@boss"]
downgrade:
  max_steps: 1
  authors:
    associations: [OWNER, MEMBER, COLLABORATOR]
    bots: ["dependabot[bot]"]
  sampling: { sampled_rate: 0.3, trusted_rate: 0.05 }
  classes:
    - name: lockfile-update
      requires: [lockfile_only]
      allowed_levels: [L0, L1]
      stage: sampled
    - name: rename-only
      requires: [rename_only]
      allowed_levels: [L0, L1, L2]
      stage: trusted
    - name: llm-judgment
      requires: []
      allowed_levels: [L1, L2]
      stage: shadow
`;

export function fixturePolicy(overrides: (yaml: string) => string = (y) => y) {
  return loadPolicy(overrides(POLICY_YAML), {});
}
