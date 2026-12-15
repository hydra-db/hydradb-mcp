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
     "Publish to npm"  --->  "Publish to MCP Registry" (PR #169 workflow pattern;
            |                  publishes server.json for the configured namespace)
            |                          |
            +---- workflow_run --------+  (falls back to npm publish until the
                                       |   registry workflow is on main)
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

## Relationship to PR #169 and the namespace

The namespace is one value, settings.registry_name in listings/directories.yaml (or the LISTINGS_REGISTRY_NAME repository variable). It is com.hydradb/mcp now. This pipeline does not publish to the Official Registry; that stays with the registry publish workflow from PR #169. The sync workflow starts after "Publish to MCP Registry" succeeds. If that workflow is not on main, it starts after "Publish to npm" instead (disable the fallback with LISTINGS_REGISTRY_WORKFLOW=true once the registry workflow exists).

If com.hydradb/mcp is kept, #169's workflow needs its login changed from github-oidc to HTTP domain auth with the MCP_PRIVATE_KEY secret, because OIDC only grants io.github.hydra-db/*. That change is not in this PR.

## Triggers

- workflow_run after "Publish to MCP Registry" or "Publish to npm" completes successfully on main.
- workflow_dispatch with apply (default false) and only.
- Weekly cron (Mondays 06:17 UTC = 01:17 Toronto): read-only --verify.

Real submissions need the repository variable LISTINGS_APPLY=true. Without it every run is a dry run.

**Early exit for irrelevant releases.** "Publish to npm" runs on every push to main, so the sync workflow is also triggered by pushes that are not releases. After checkout (full history), the first step, "Skip if nothing listing-relevant changed" (id gate), runs listings/gate.sh. It reads state.json from the listings-state branch, which records the last synced version and commit in lastRun (written by an apply run, saved by the workflow). The run continues if, since that commit, something under listings/, server.json or .github/workflows/sync-mcp-listings.yaml changed, or if the package.json version at the released commit differs from the last synced version. Comparing with the last synced version, rather than the previous commit, also catches a release pushed as two or more commits. Otherwise the step logs "nothing listing-relevant changed, skipping", every later step is skipped, and the run ends green as a no-op. Manual (workflow_dispatch) and weekly scheduled runs always continue. If there is no state yet, the fetch fails, or the recorded commit is unavailable, the step runs the sync to be safe. The triggers and the job if condition are unchanged. Tests: node --test listings/test/*.test.mjs (also run in CI).

## Setup

1. Decide the namespace; set settings.registry_name if it is not com.hydradb/mcp.
2. Add secret LISTINGS_GITHUB_TOKEN: a fine-grained PAT or GitHub App token for the PR account, with public-repo fork, contents and pull-request write. Choose the account (see open questions).
3. Set variables LISTINGS_SUPPORT_EMAIL and LISTINGS_LOGO_URL (public HTTPS URL of listings/assets/logo-400.png).
4. LobeHub, once: a person runs lhm login, lhm github connect and claims hydra-db-hydradb-mcp; store ~/.lobehub-market/user-credentials.json as LOBEHUB_USER_CREDENTIALS.
5. Glama: an org member claims the listing and adds the Glama badge to the README (unblocks punkpeye/awesome-mcp-servers).
6. Fill the remaining placeholder values in settings.vars (Glama connector namespace and backlink, Cursor plugin repo, review contact).
7. Run node listings/sync.mjs and review listings-out/.
8. Set LISTINGS_APPLY=true when the planned PRs and issues are approved.

## Secrets and variables

| Name | Kind | Used for |
| --- | --- | --- |
| LISTINGS_GITHUB_TOKEN | secret | Forks, branches, PRs and issues on other repos |
| LOBEHUB_USER_CREDENTIALS | secret | LobeHub CLI login (contents of user-credentials.json) |
| GITHUB_TOKEN (built-in) | token | Summary issue and listings-state branch in this repo; read-only GitHub calls in dry runs |
| LISTINGS_SUPPORT_EMAIL, LISTINGS_LOGO_URL | variables | Template values |
| LISTINGS_APPLY | variable | Enables real submissions on release runs |
| LISTINGS_REGISTRY_NAME | variable | Optional namespace override |
| MCP_PRIVATE_KEY | secret | Only for the registry publish workflow if com.hydradb/mcp is chosen; not used by this runner |

## The 19 directories

The checklist has 19 rows; row 18 groups three lists, so the config has 21 entries.

| # | Directory | Method | Level | Why |
| --- | --- | --- | --- | --- |
| 1 | Official MCP Registry | registry-sync | Automated (by the publish workflow) | Publishing is automated by the #169-style workflow; this runner verifies the version. For com.hydradb/mcp that workflow needs the HTTP key secret. |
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

Count by checklist row (19): **2 automated** (Official Registry, PulseMCP), **9 partial** (Glama connector, Glama server, GitHub/VS Code, Docker, LobeHub, both punkpeye lists, Cline, other lists), **8 manual or not possible** (Claude, Cursor Marketplace, Antigravity, mcpservers.org, mcp.so, cursor.directory, OpenAI, Smithery). By the 21 entries: 2 automated, 10 partial, 9 manual/not possible.

"Partial" means the submission or check is automated but a person still has to merge, review, claim, or do a one-time login.

## Limits

- Forms are never submitted by a headless browser. They need sign-ins or partner review, and automated submission is not sanctioned by those sites.
- Awesome-list entries are one-time; version bumps do not change them.
- The GitHub onboarding comment for the GitHub MCP Registry is drafted, not posted.

## Test results

See test-results.txt (15/15 unit tests pass) and dry-run-1.11.4.txt / dry-run-1.11.4/ (dry run against 1.11.4 with live read-only checks, 0 GitHub writes).
