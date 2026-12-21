# limena CI

This repository runs the [limena](https://limena.app) accessibility scanner on every pull request against the default branch. The workflow lives at `.github/workflows/limena.yml`.

## What it does

On each PR:

1. Finds the pull request's preview, waiting up to 10 minutes for it to build ("Finding your preview", below).
2. Queues an accessibility audit against that URL via limena's API.
3. Waits for the audit to finish (10-minute timeout).
4. Posts the advisory findings as one pull request review.
5. Fails the check if — and only if — there were deterministic failures.

Beside it, a second job walks the journeys this change affects on the same
preview site ("The journey check", below).

The full report lives in your limena dashboard, linked from the check status.

## What fails the build, and what only comments

limena records, for every WCAG success criterion, how honestly software can
assess it. The check uses that directly.

**Deterministic — these fail the check.** Seven criteria, where a limena
verdict stands without anyone reviewing it:

| Criterion | |
|---|---|
| 1.3.1 | Info and Relationships |
| 1.3.4 | Orientation |
| 1.4.3 | Contrast (Minimum) |
| 2.4.1 | Bypass Blocks |
| 2.5.8 | Target Size (Minimum) |
| 4.1.1 | Parsing |
| 4.1.2 | Name, Role, Value |

**Advisory — these never fail the check.** Everything else, including the
fourteen criteria where the signal is reliable but the verdict is a judgement:
1.1.1 Non-text Content, 1.3.5, 1.4.4, 1.4.10, 1.4.11, 1.4.12, 2.1.1, 2.1.2,
2.4.2, 2.4.3, 2.4.4, 2.4.7, 3.1.1 and 4.1.3.

Read that list before you rely on the check. **An image with no alt attribute
is 1.1.1, so it is advisory**: the criterion is graded on whether the alt text
is any good, which is a question about your page that a scanner cannot answer.
A pull request carrying only findings like that one goes green, with comments
on it.

## The review comments

Advisory findings are posted as a single review, marked as comments rather than
as a change request, so nothing sits on the pull request as an unresolved
blocker.

Where limena can name the line, the comment lands on it. Where it can also
write the fix — today that means adding an `alt` attribute that is missing —
the comment carries a `suggestion` block you can commit from the GitHub UI.
The text is proposed by the model configured in your limena workspace, from the
image and the page around it. **Read it before you commit it.** It is a
proposal about your content, and limena has never claimed a model can decide
what your image means.

Findings whose markup is not in the diff are listed in the review body instead.
limena locates an element by looking for it in the lines your pull request
added; when that is ambiguous, it says so rather than guessing a line number.

A pull request with no advisory findings gets no review at all.

**Pull requests from forks get no review.** GitHub issues a read-only
`GITHUB_TOKEN` to a workflow triggered by a fork, so the review cannot be
posted. The step is marked `continue-on-error`, so the check still runs and
still gates: the comments are what is missing, not the scan.

## The journey check

A second job, `journeys`, answers a different question: can people still get
through your service? limena knows your program's journeys (the paths real
people take, such as renewing a licence). On each pull request it chooses the
journeys this change could affect, walks them on the preview site in a real
browser, and gives each one a verdict.

**It fails the check only when a journey is broken**: a new barrier on one of
the deterministic criteria above, on a step this change touches, or a path
that people could finish on your live site and cannot finish on the preview.
Barriers your live site already has are listed, and never fail the check.
A journey limena could not check is said to be not checked, never clear.

It posts one comment on the pull request and edits that same comment on every
run. It also uploads the full result as the artifact `limena-journeys`
(`limena-journeys.json`), which is what a coding agent should read. Job
log lines name the file and step of each broken journey.

If limena cannot finish the check, the job fails: nothing was verified. If
nothing was checked (no journey is affected, or none could be walked on a
preview), the job passes and the comment says plainly that nothing was
verified.

A newer commit cancels the run for an older one.

### Which journeys

1. **Your map**, if this repository has `.github/limena-journeys.yml`:

   ```yaml
   # Which source paths belong to which journey steps.
   # Globs match changed files. Journeys are named by their limena slug.
   journeys:
     renew-a-licence:
       - paths: ["src/renewal/payment/**", "src/components/CardForm.tsx"]
         steps: [2]                  # step positions; omit for every step
       - paths: ["src/renewal/**"]
   always:                            # paths that touch everything
     - "src/styles/tokens/**"
   ignore:                            # paths that touch nothing a person sees
     - "**/*.test.*"
     - "docs/**"
   ```

   Globs support `**`, `*`, `?` and `{a,b}`. A map holds at most 200
   paths. A path or slug that matches nothing is a warning in the result; it
   never fails the check.
2. **Your routes**: a changed route file in Next.js, Remix or React Router,
   SvelteKit or Astro selects the journey steps on that address.
3. **Your imports**: `.limena/journey-graph.mjs` follows the imports from each
   changed file to the page and layout files that use it, directly or through
   other files, and those pages select their steps as in 2. A change to a
   shared component reaches the pages that render it.
4. **Your top journeys**, by value, when neither your map nor your routes
   select anything, when a path under `always` changed, or when the import
   graph could not fully trace a changed file (an import it could not resolve
   or a file it could not read may lead to it, or it reached one of its
   limits). The import graph only adds journeys: it never narrows the check,
   and within the limit of five, journeys your map or routes chose come first.

At most five journeys and fifteen routes are walked per check; any beyond that
are listed as not checked.

### Limits, said up front

- The import graph reads import statements, not what your code does at run
  time. An import through an alias it does not know (a custom bundler alias,
  a generated file) cannot be followed; the file is then untraced and your top
  journeys are added. It follows relative paths, `tsconfig.json` and
  `jsconfig.json` `baseUrl` and `paths`, SvelteKit's `$lib`, and the
  workspace packages your `package.json` or `pnpm-workspace.yaml` names.
- Its limits: 20,000 files read, 1 MB per file (a larger file is skipped and
  named in the log), 25 files from a changed file to a page, 60 seconds. Each
  is named in the log when it is reached, and a file it could not finish
  tracing adds your top journeys.
- It needs Node 18 or later, which every GitHub-hosted runner has. Without
  Node, or without the file, journeys are chosen from file names alone.
- A barrier counts as new per rule per page: a second contrast failure on a
  page that already has one does not fail the check.
- A step limena has never checked on your live site has no baseline, so it is
  reported as not compared. Walk the journey in limena once first.
- A journey that relies on a captured sign-in is not checked on a preview.
- The preview site must be reachable from the internet. limena's browser loads
  it the way a visitor's does.

### Your test data goes to the preview address

A journey that signs in through its own steps types the test values you saved
for it in limena (test profiles) into the preview site. **Those values go to
the preview address the check uses** ("Finding your preview", below). Anyone
who can change this repository's Actions variables or this workflow can point
the check, and those test values, at a site they choose. Use test accounts
that open nothing real, and treat `LIMENA_PREVIEW_URL` as you treat the
workflow file.

## What this sends to limena

**For the page scan and its review comments**, the workflow sends limena the
changed files of the pull request (the same patch text GitHub shows in the
Files tab) along with the audit id. Files GitHub does not give a patch for
(binaries, very large files) are not sent. **To send no source at all**, set
the Actions variable `LIMENA_SEND_DIFF` to `false`: the review step is
skipped, the scan and its gate run exactly as before, and the advisory findings
stay in your limena dashboard instead of on the pull request.

**For the journey check**, the workflow sends:

- The preview address, the repository name, the PR number, the commit and the
  branch name.
- The **names** of the files the pull request changed. Not their contents.
- The text of `.github/limena-journeys.yml`, if present.
- For each changed file, the names of the page and layout files that use it,
  found by reading your repository's imports on the CI runner. Only those file
  names are sent: not their contents, not the other files in between, and not
  your import statements. The full list is printed in the job log ("Trace
  changed files to pages") before it is sent.
- limena's worker then loads the preview site, as any visitor's browser would.

### The import graph script

`.limena/journey-graph.mjs` is one readable file in this repository. It uses
only Node's `node:fs` and `node:path`, makes no network request, and never
runs, evaluates or builds your code (it reads `tsconfig.json` as JSON). It is
yours: it changes only when you merge a change to it. When limena has a newer
version, the install action opens an update pull request for you to review,
and limena reads the output of older versions too. Like the workflow, the run
on a pull request uses the copy in that pull request.

Comments and reviews are posted back by the workflow using the repository's own
`GITHUB_TOKEN`, so limena needs no GitHub connection and no access to this
repository.

## Signing in

**By default this workflow needs no secret.** Each job asks GitHub for a
short-lived OIDC token addressed to limena (`id-token: write`), and limena
checks GitHub's signature on it and the repository it names. limena accepts a
token only for the program this workflow is bound to, and only if GitHub's
numeric id for this repository is the one limena recorded when you pressed
Install CI. There is nothing to store, leak or rotate, and a token expires
within minutes.

- **GitHub never reuses a repository id.** If this repository is deleted and
  another is created under the same name, its tokens are refused.
- **Pull requests from forks cannot sign in.** GitHub gives a fork's run no
  token, as it gives it no secrets. If a private repository's admin has turned
  on "Send write tokens to workflows from fork pull requests", GitHub would
  issue one; limena then asks GitHub, through your workspace's GitHub
  connection, where the pull request comes from, and refuses any whose branch
  is not in this repository.
- **The repository's owner must match too**, as well as its id. If the
  owning account is renamed, link the repository again and press Install CI.
- **If the repository linked to the program changes**, limena forgets the old
  id. Press Install CI again to record the new one.
- **A token is refused with "no GitHub repository id on record"** when the
  program was linked before keyless sign-in existed. Press Install CI once.

### Or a key

To sign in with a key instead, set this secret. When it is set, the workflow
uses it and asks GitHub for nothing.

| Name | How to get it |
|---|---|
| `LIMENA_API_KEY` | limena.app -> Settings -> API Keys -> a key with the **CI check only** scope. |

A CI check only key opens the endpoints this workflow calls and nothing
else: it can start checks in your workspace and read their results, and is
refused everywhere else in limena's API. A key with write scope also works,
but reaches much more than this check needs. To move from a key to keyless,
delete the secret.

## Finding your preview

Nothing needs setting. Each run waits up to 10 minutes for your host to finish
building the pull request's preview, and uses the first of these it finds for
the pull request's commit:

1. **Netlify:** the address in Netlify's "Deploy Preview" commit status.
2. **A GitHub deployment** of the commit that is not production: Vercel with
   GitHub deployments turned on, and most other hosts.
3. **Vercel**, once Vercel is connected in limena (Integrations -> Vercel).
   limena asks Vercel for the ready preview built from this commit of this
   repository. A new Vercel project reports no deployment to GitHub, so this
   is how limena finds it.

A production deployment is never used. To name the address yourself instead,
set the Actions variable below; when it is set, the steps above are skipped.

### Previews behind a sign-in

Before anything is checked, limena opens the preview once. If the preview asks
visitors to sign in, the check is marked "not checked" with the one setting to
change. It never fails the build and never passes it.

- **Vercel:** once Vercel is connected in limena, limena reads the project's
  Protection Bypass for Automation from Vercel for each check (and creates one,
  labelled "limena journey check", when the project has none). It is never
  stored. It is sent only to the preview's own address, never to another site
  the preview loads from.
- **Netlify:** Netlify has no way to let a check past its sign-in. In Netlify,
  open Project configuration -> Access & security -> Visitor access and turn
  protection off for deploy previews.

### Optional variable

In **Settings -> Secrets and variables -> Actions**:

| Name | Example |
|---|---|
| `LIMENA_PREVIEW_URL` | `https://journey-check-demo-pr-${PR_NUMBER}.preview.example.com` |

`${PR_NUMBER}` is replaced at run time. A manual run (`workflow_dispatch`) can name an address for that run only, in its `preview_url` input.

Optional: `LIMENA_SEND_DIFF` set to `false` stops the review step sending
your changed files' patch text to limena ("What this sends to limena", above).

## Keeping this check secure

The workflow is built so that the key stays out of reach of anyone outside
your repository:

- It signs in without a key by default ("Signing in", above): nothing to
  leak, and a token that works for this repository's program alone, for
  minutes.
- It runs on `pull_request`, never `pull_request_target`. A pull request
  from a fork gets no secrets and no OIDC token, so a fork never sees
  `LIMENA_API_KEY` and cannot sign in as this repository.
- It grants nothing by default (`permissions: {}`), and each job asks only
  for `contents: read`, `pull-requests: write` and `id-token: write`. The `GITHUB_TOKEN` it
  uses expires when the run ends and reaches only this repository.
- Values a pull request controls, such as the branch name, reach the scripts
  through environment variables and `jq`, never pasted into shell or JSON.
- The actions it uses are pinned to a full commit, not a movable tag.

Four things only you can set, and we recommend all four:

1. **No key, or a CI check only key for this repository alone.** Keyless
   ("Signing in") is the safer of the two. If you keep a key, mint one with
   the CI check only scope and name it after the repository: it opens this
   workflow's endpoints and nothing else, revoking it breaks nothing else, and
   every request it makes is logged under that name in Settings -> API Keys.
   Rotate it on a schedule.
2. **Review for workflow changes.** Anyone who can push a branch here can edit
   this workflow in their own pull request and, in that run, read the key or
   sign in to limena as this repository; GitHub cannot prevent it. Add a `CODEOWNERS` entry for `.github/workflows/`,
   `.github/limena-ci.md` and `.limena/`, and require code owner review in
   your branch protection, so such a change cannot merge unreviewed. Treat the
   `LIMENA_PREVIEW_URL` variable the same way (see "Your test data goes to
   the preview address").
3. **Secret scanning with push protection** (Settings -> Code security), so a
   pasted `lmn_` key is caught before it is pushed.
4. **Dependabot for actions**, so the pinned commits move to new releases by
   pull request:

   ```yaml
   # .github/dependabot.yml
   version: 2
   updates:
     - package-ecosystem: github-actions
       directory: /
       schedule:
         interval: weekly
   ```

## For coding agents

Install CI also points coding agents (Claude Code, Cursor, Codex and others
that read `AGENTS.md` or `.mcp.json`) at limena:

- **`AGENTS.md`** has a limena section between the `limena:start` and
  `limena:end` markers. It tells an agent to ask limena which journeys a change
  touches before making it, to check them on a preview, and to read
  `limena-journeys.json` when this check fails. The rest of the file is yours;
  a reinstall replaces only the text between the markers.
- **`CLAUDE.md`** imports `AGENTS.md` (`@AGENTS.md`), because Claude Code reads
  `CLAUDE.md`. Added only when it was not there.
- **`.mcp.json`** names the `limena` MCP server by its address. No key is in the
  file: the first time an agent calls limena, the person running it signs in
  and approves what the agent may do, and the agent acts as that person.
  Other servers in the file are left as they were.
- **`.limena/config.json`** records the program (`8125a9b7-b221-406d-b025-dba0d585c858`) so agents
  and scripts do not have to be told it.

## Engagement binding

This workflow is bound to limena engagement `8125a9b7-b221-406d-b025-dba0d585c858` in workspace `limena-sandbox/journey-check-demo`. To rebind, re-run the "Install limena CI" action from the limena dashboard.

## Threshold overrides

There is no threshold to set. What blocks is decided by criterion, not by
severity, and the list is above. A per-criterion allowlist is not built.

## Removing limena CI

Delete `.github/workflows/limena.yml`, `.limena/journey-graph.mjs`, `.limena/config.json` and this file, the limena section of `AGENTS.md` (between the `limena:start` and `limena:end` markers) and the `limena` entry in `.mcp.json`. The limena dashboard will keep the engagement linkage intact in case you want to reinstall later.
