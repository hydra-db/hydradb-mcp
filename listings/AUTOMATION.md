# HydraDB MCP listing automation

Status: built and tested in dry-run mode only. Nothing has been submitted, no PR or issue has been opened, nothing was published.

## What it does

After each release of @hydradb/mcp, one runner checks or updates HydraDB's listing in every directory:

- **registry-sync**: read-only checks that the Official MCP Registry and the directories fed by it (GitHub MCP Registry / VS Code, Glama connector, PulseMCP) show the current version.
- **github-pr**: forks the target list if needed, creates branch hydradb-mcp-<version>, inserts the entry idempotently (alphabetical or at the end of the section), and opens or updates one PR. Skips when the entry is already on the upstream default branch or our PR was merged. If an earlier PR was closed without merging, it stops and asks a human.
- **github-issue**: opens one submission issue (Cline), never twice.
- **cli**: LobeHub through @lobehub/market-cli. Compares the listed version with package.json and updates when behind.
- **form / manual**: never submits. Writes prefilled answers and a checklist item for a person.

It writes summary.md (also posted to a summary issue in apply mode) listing every directory's status and the manual steps that remain. state.json records the last submitted version per directory; it lives on the listings-state branch so reruns are idempotent.

## Architecture

    merge to main (version bump)
            |
            v
     "Publish to npm" succeeds on main
            |
            |  workflow_run
            v
                  .github/workflows/sync-mcp-listings.yaml
                     |  restore state.json from listings-state
                     v
                  listings/sync.mjs (package.json, server.json, directories.yaml)
                     |
      +---------+---------+--------+---------+----------+
      v         v         v        v         v          v
   registry  github-pr  github-   cli       form      manual
    -sync    (fork,     issue    (LobeHub) (prefilled (checks +
   (verify)  branch,                       answers)   checklist)
             insert, PR)
                     |
                     v
       listings-out/summary.md -> summary issue + job summary + artifact
       state.json -> listings-state branch

Files:

| Path | Purpose |
| --- | --- |
| listings/directories.yaml | One entry per directory: method, target, templates, version flag, secrets, cadence, automation level. Adding a directory = one entry + template. |
| listings/sync.mjs | Runner. --dry-run (default), --apply, --verify, --only <id>, --registry-name, --summary-issue. |
| listings/lib/ | YAML reader, context/rendering, GitHub client (refuses writes in dry run), markdown insertion, handlers. |
| listings/templates/ | Submission content rendered from server.json, package.json and settings.vars. |
| listings/test/ | Unit tests with a mock GitHub and mock HTTP: node --test listings/test/*.test.mjs |
| listings/assets/logo-400.png | 400x400 logo (needs a public URL for logoUrl). |
| server.json | Registry record for com.hydradb/mcp 1.11.4. |
| .github/workflows/sync-mcp-listings.yaml | Trigger workflow. |

No npm dependencies: the YAML reader is listings/lib/yaml.mjs. Node 18+.

## Namespace and the manual registry publish

The namespace is one value, settings.registry_name in listings/directories.yaml (or the LISTINGS_REGISTRY_NAME repository variable). It is com.hydradb/mcp. PR #169, which used io.github.hydra-db/hydradb-memory, was closed in favor of PR #184.

Publishing to the Official MCP Registry stays manual for each release. There is no registry publish workflow. After npm has the new version, the owner (TBD) updates the versions in server.json if needed, runs `mcp-publisher login http --domain hydradb.com`, then `mcp-publisher publish`. The domain must first be verified with the file at https://hydradb.com/.well-known/mcp-registry-auth.

This pipeline never publishes to the registry; it only checks it. Between the npm publish and the manual registry publish, the official-registry check reports "waiting-manual-publish" and adds the publish as a pending manual step. It does not fail. Entries that depend on the registry (GitHub MCP Registry / VS Code, Glama connector, PulseMCP) report "waiting-registry" until the server is listed.

## Account for outside PRs and issues

PRs and issues on outside directory repos are opened by a dedicated HydraDB bot account. The account is not created yet (name TBD). settings.pr_account in listings/directories.yaml stays empty until then; empty means the account behind LISTINGS_GITHUB_TOKEN. LISTINGS_GITHUB_TOKEN must be a classic personal access token from that bot account, with only the public_repo scope. Fine-grained tokens cannot fork or open PRs and issues on public repos the account does not own. Keep the bot account out of any org, give the token an expiry, and rotate it before it expires. Until the token is set, dry runs skip the check for earlier PRs from the bot account.

## Triggers

- workflow_run after "Publish to npm" completes successfully on a push to main.
- workflow_dispatch with apply (default false) and only.
- Weekly cron (Mondays 06:17 UTC = 01:17 Toronto): read-only --verify.

Real submissions need the repository variable LISTINGS_APPLY=true, for release runs and manual runs alike. A manual run with apply set still runs dry unless LISTINGS_APPLY is true and the run is on main. Without it every run is a dry run.

**Early exit for irrelevant releases.** "Publish to npm" runs on every push to main, so the sync workflow is also triggered by pushes that are not releases. After checkout (full history), the first step, "Skip if nothing listing-relevant changed" (id gate), runs listings/gate.sh. It reads state.json from the listings-state branch, which records the last synced version and commit in lastRun (written by an apply run, saved by the workflow). Until the first successful apply run saves lastRun, there is no state to compare with, so every push to main runs the sync. After that, the run continues if, since that commit, something under listings/, server.json or .github/workflows/sync-mcp-listings.yaml changed, or if the package.json version at the released commit differs from the last synced version. Comparing with the last synced version, rather than the previous commit, also catches a release pushed as two or more commits. Otherwise the step logs "nothing listing-relevant changed, skipping", every later step is skipped, and the run ends green as a no-op. Manual (workflow_dispatch) and weekly scheduled runs always continue. If there is no state yet, the fetch fails, or the recorded commit is unavailable, the step runs the sync to be safe. Tests: node --test listings/test/*.test.mjs (also run in CI).

## Setup

1. Namespace: com.hydradb/mcp (settled).
2. Create the dedicated HydraDB bot account. Create the dedicated HydraDB bot account. Add secret LISTINGS_GITHUB_TOKEN: a classic personal access token from that bot account, with only the public_repo scope.
3. Name the owner of the manual registry publish (TBD).
4. Set variables LISTINGS_SUPPORT_EMAIL and LISTINGS_LOGO_URL (public HTTPS URL of listings/assets/logo-400.png).
5. LobeHub, once: a person runs lhm login, lhm github connect and claims hydra-db-hydradb-mcp; store ~/.lobehub-market/user-credentials.json as LOBEHUB_USER_CREDENTIALS.
6. Glama: an org member claims the listing and adds the Glama badge to the README (unblocks punkpeye/awesome-mcp-servers).
7. Fill the remaining placeholder values in settings.vars (Glama connector namespace and backlink, Cursor plugin repo, review contact).
8. Run node listings/sync.mjs and review listings-out/.
9. Set LISTINGS_APPLY=true when the planned PRs and issues are approved.

## Secrets and variables

| Name | Kind | Used for |
| --- | --- | --- |
| LISTINGS_GITHUB_TOKEN | secret | Forks, branches, PRs and issues on other repos. Classic personal access token from the dedicated HydraDB bot account (TBD), public_repo scope only |
| LOBEHUB_USER_CREDENTIALS | secret | LobeHub CLI login (contents of user-credentials.json) |
| GITHUB_TOKEN (built-in) | token | Summary issue and listings-state branch in this repo; read-only GitHub calls in dry runs |
| LISTINGS_SUPPORT_EMAIL, LISTINGS_LOGO_URL | variables | Template values |
| LISTINGS_APPLY | variable | Enables real submissions on release runs and manual runs |
| LISTINGS_REGISTRY_NAME | variable | Optional namespace override |

## The 19 directories

The checklist has 19 rows; row 18 groups three lists, so the config has 21 entries.

| # | Directory | Method | Level | Why |
| --- | --- | --- | --- | --- |
| 1 | Official MCP Registry | registry-sync | Manual publish | A person publishes server.json after each release (owner TBD); this runner verifies the version and reports "waiting-manual-publish" until then. |
| 2 | Glama connector | registry-sync | Partial | Imported hourly from the Official Registry; claiming and test profile are one-time human steps. |
| 3 | Glama server listing | manual | Partial | Glama re-crawls the repo; claiming needs an org member, no API. |
| 4 | GitHub MCP Registry / VS Code | registry-sync | Partial | First onboarding is curated by GitHub after a discussion comment; later versions sync. |
| 5 | PulseMCP | registry-sync | Automated | Submissions paused; ingests the Official Registry. Verify only. |
| 6 | Docker MCP Catalog | github-pr | Partial | PR opened automatically; Docker reviews and merges, may ask for test credentials. Needs logo URL. |
| 7 | Claude Connectors Directory | form | Manual | Signed-in portal, paid Claude plan, manual review. |
| 8 | Cursor Marketplace | form | Manual | Signed-in portal, plugin repo, manual review. |
| 9 | Antigravity Marketplace | form | Manual | Partner Google Form behind Google sign-in. |
| 10 | LobeHub | cli | Partial | CLI updates after a one-time browser login and claim. |
| 11 | punkpeye/awesome-mcp-servers | github-pr | Partial | PR automated once the Glama backlink exists; maintainers merge. |
| 12 | punkpeye/awesome-remote-mcp-servers | github-pr | Partial | Needs Glama connector badge and website backlink; maintainers merge. |
| 13 | Cline Marketplace | github-issue | Partial | Issue automated after logo and install-test confirmation; Cline reviews. |
| 14 | mcpservers.org | form | Manual | Web form, manual review, no API. |
| 15 | mcp.so | form | Manual | Web form behind sign-in, no API. |
| 16 | cursor.directory | form | Manual | Web form, sign-in likely, no API. |
| 17 | OpenAI plugin directory | form | Manual | Verified org, domain verification, video, test cases. |
| 18a | appcypher/awesome-mcp-servers | github-pr | Not possible | Repository is archived (read-only), found 14 Dec 2026. |
| 18b | jaw9c/awesome-remote-mcp-servers | github-pr | Partial | PR automated; maintainers merge. |
| 18c | TensorBlock/awesome-mcp-servers | github-pr | Partial | PR automated; maintainers merge. |
| 19 | Smithery | manual | Not possible | No self-publish route since 31 Oct 2026. |

Count by checklist row (19): **1 automated** (PulseMCP), **1 automated check with a manual publish** (Official Registry), **9 partial** (Glama connector, Glama server, GitHub/VS Code, Docker, LobeHub, both punkpeye lists, Cline, other lists), **8 manual or not possible** (Claude, Cursor Marketplace, Antigravity, mcpservers.org, mcp.so, cursor.directory, OpenAI, Smithery). By the 21 entries: 1 automated, 1 automated check with a manual publish, 10 partial, 9 manual/not possible.

"Partial" means the submission or check is automated but a person still has to merge, review, claim, or do a one-time login.

## Limits

- Forms are never submitted by a headless browser. They need sign-ins or partner review, and automated submission is not sanctioned by those sites.
- Awesome-list entries are one-time; version bumps do not change them.
- The GitHub onboarding comment for the GitHub MCP Registry is drafted, not posted.

## Test results

CI runs the listings tests on every PR (listings tests job): node --test listings/test/*.test.mjs.
