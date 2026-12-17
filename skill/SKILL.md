---
name: ihadrop
description: Working with ihadrop, the CLI that deploys files from a git commit range to a server over SFTP/FTP(S), audits the server against git, scans it for files that should not be there, fetches single files and rolls deploys back. Use this skill whenever a project has a `.ihadrop.json`, or the user mentions ihadrop, deploying/wgrywanie to prod or stage, "audyt serwera", "skan", "rozjazdy", "fetch"/"pobierz plik z serwera", rollback, a run log id like 2026-11-20_141308, or asks what an audit or scan result means, how to configure an environment, or why an ihadrop run failed - even if they do not name the tool. Covers the command syntax, where local data (logs, audits, scans, fetched files, backups) lives and how to read it, and the rule that Claude prepares commands while the user runs them.
---

# ihadrop

ihadrop deploys the files changed in a git commit range to a server (SFTP, FTPS, FTP), and every change waits for a human decision in a terminal. Around that: `audit` compares every file on the server with git, `scan` looks for files that should not be on the server (webshells, droppers), `fetch` downloads named files for review, `rollback` undoes a deploy, `log` replays any run step by step.

The source of truth for syntax is `ihadrop --help` and the README in the ihadrop repo (`README.md`, Polish: `README.pl.md`). This skill keeps only what is stable; when the two disagree, trust `--help`.

## Who runs what

**You do not run ihadrop against real servers. The user does.** Every command that connects (deploy, rollback, audit, scan, fetch, init/env add with a connection test) talks to a production or client server, asks for confirmations that only a human may give, and is deliberately blocked without a real terminal. So:

- Prepare the exact command, explain in one or two sentences what it will do and what it will ask, and let the user run it (in Claude Code they can type `! ihadrop ...`, but interactive prompts work best in their own terminal).
- Never try to get around the confirmations: no piping `yes`, no `--answers` files for real hosts, no editing `allowNonInteractive` into the private config to make something "just work". Human in the loop is the product, not an obstacle.
- If the user's own instructions forbid any access to some servers (e.g. a client's policy), that also covers ihadrop.
- Commands that only read local data are fine to run yourself: `ihadrop` (list environments), `ihadrop log`, `ihadrop log <id>`, `ihadrop audit` / `ihadrop scan` without an env (lists), `ihadrop --help`. `prune` and `scan --accept` change local data and ask `[y/N]` - prepare them for the user.

## Commands

Run inside the project repo (the one with `.ihadrop.json`).

```
ihadrop                              # environments of this project
ihadrop init | env add [name]        # config wizard (terminal only)
ihadrop <env> [range]                # deploy A..B or one commit; no range = suggestion from the local deploy log
ihadrop rollback [id|env/id]         # list backups / undo a deploy
ihadrop log [id]                     # list runs / one run step by step
ihadrop audit [env]                  # list audits / compare server with origin/<branch> (SSH + PHP on server)
ihadrop audit <env> --scan [--fetch] # audit and scan in one pass
ihadrop scan [env] [--since 30d] [--fetch]
ihadrop scan <env> --accept|--unaccept <path|dir>...   # mark findings from the latest scan as legitimate (local only)
ihadrop fetch <env> <path>...        # download only these files (SSH, needs a saved scan of that env)
ihadrop prune [--all] [...]          # clean local data (preview, then y/N)
ihadrop config logs on|off [--all]
```

**Push before deploy.** ihadrop deploys only commits that are already on the remote: the end of the range (and a single commit) must be reachable from `origin/<branch>` of that env (`.ihadrop.json`). Before you hand over a deploy command, push and confirm it: `git push origin <branch>`, then `git merge-base --is-ancestor <end> origin/<branch>`. Never give a range that ends on a local-only commit.

The verb comes first: `ihadrop fetch prod x.php`, not `ihadrop prod fetch` and not `scan --fetch x.php` (old syntax, now an error). Environment names cannot be a command name.

What the user will be asked, so you can tell them up front:
- **Every connection**: an unknown host key is shown with its fingerprint (accept once; a changed key is a hard stop). A password prompt during SFTP means the key is encrypted (passphrase) or was not accepted and the server allows passwords.
- **audit / scan**: consent `[y/n]` to upload a temporary `ihadrop-audit.php` beside the webroot (falls back into the webroot when the parent is not writable; it refuses HTTP, is mode 600 and is always removed and verified). Scan also asks the mode: `[f]` fast (default: names, extensions, content of PHP/JS/.htaccess/text up to 1 MB) or `[d]` deep (also image content, slower). With `--fetch`, a final `[y/N]` with the list, count and size of files to download.
- **fetch**: no scan, no upload. Paths relative to the webroot (leading `./` or the full webroot path accepted), at most 50, any regular file (also gitignored ones like `app/config/parameters.php`), each up to 5 MB, never through a symlink. Needs an earlier scan of that env: files go into the **latest scan's** folder (`ihadrop scan` lists it). A file already there is kept, not re-downloaded. Before connecting it shows each path with its categories in that scan and asks `[y/N]`. The 50-path limit is easy to forget when the list comes from an audit: write the paths to a file, split it up front (`split -l 50 -d --additional-suffix=.txt list.txt part`) and hand the user one `ihadrop fetch <env> $(cat part00.txt)` per part.
- **deploy / rollback**: one decision per drift (`d` diff, `o` overwrite, `s` skip, `q` quit; diffs ignore CR at end of line and say when line endings differ too), confirmation of deletes, then typing the confirm word (default: the env name). Drift where a text file differs from base or target only in line endings (CRLF vs LF) is not asked: it is overwritten with the target (backed up, decision `eol-only` in the manifest, `eolOnly`/`eolSide` in the run log), listed apart in the check and counted in the plan and the final report.

Exit codes: 0 done, 1 error or failed run, 2 usage error, 3 aborted or declined, 4 scan done with findings.

## Configuration

- **Project file** `.ihadrop.json` in the repo root (usually in `.git/info/exclude`, not committed): `project`, `localRoot`, `exclude`, `auditExclude`, and `environments.<env>` with `host`, `port`, `protocol` (`sftp` default, `ftps`, `ftp`), `webroot`, `branch` (the only branch that may be deployed there), `url`, `confirmWord`, `php` (interpreter for audit/scan, e.g. `/usr/bin/php72`), `connections` (FTP).
- **Private file** `~/.config/ihadrop/<project>.json`, mode 600: `language`, and per env `username`, `privateKey` (absolute or `~/`), `password` (FTP/FTPS only), `passwordCommand` (any protocol, not with `password`), `allowNonInteractive`. Secrets never go into the project file; ihadrop refuses to run if they do or if the private file is readable by others.
- **`passwordCommand`**: argv array, e.g. `["pass", "show", "hosting/prod"]`, run without a shell; the first stdout line is the password. SFTP order: privateKey -> agent -> passwordCommand -> prompt. Notices: `password-command-used` (fine), `-exit` / `-missing` / `-empty` / `-error` (the command failed: check it by running it yourself in a terminal), `-rejected` (the server refused it: the stored secret is outdated). After each failure ihadrop asks for the password. Help the user set it up (e.g. `pass insert`, `gpg-agent.conf` cache TTL), but the user runs those commands and types the secrets; never read or print the password yourself.
- Unknown keys are errors, never ignored. Adding an environment by hand is fine (edit both files); the wizard is `ihadrop env add`. Do not put real hosts or secrets anywhere else (commits, notes).

## Local data

Everything lives under `~/.local/share/ihadrop/` (or `$XDG_DATA_HOME/ihadrop/`). Read it directly when the user asks what happened; it contains server content and possibly secrets, so keep it local and do not paste large chunks of it into external services. If the harness blocks reading it (some projects restrict access to server copies), say so and ask the user to allow it or paste the relevant part; do not look for a way around it.

| What | Where | Format |
|---|---|---|
| Run logs | `logs/<project>/<id>.jsonl` | one JSON event per line: `start` (kind, env, host, webroot), `answer` (question + answer), per-file events, `verify` (the verification after the last write started, `total` files; a log that ends here means the files are in place and only the check was running or was cut off), `end` (status, errors; `aborted` with reason `verify-interrupted` = Ctrl+C during the verification: every file is in place, `verifyInterrupted` says how many were checked, running the same range again finishes the check). `ihadrop log <id>` renders it readably - prefer that. |
| Audits | `audits/<project>/<env>/<id>.json.gz` (older: `.json`) | `{ref, target, at, report: {counts, files: [{path, category, server, repo, origin?}]}}`. Read with `zcat` and `jq`. `origin` (older/off-branch): `commit`, `date`, `subject`, `onBranch`, and for off-branch `branches` (refs containing the commit) and `refDate` (last change of the path on the deployed branch). `pending/` holds records of scripts that may still be on the server; ihadrop warns about them itself. |
| Scans | `scans/<project>/<env>/<id>.json.gz` | `{ref, target, at, mode, sinceDays, findings: [{path, categories, patterns, size, mtime, hash, weight}], recent, counts}` |
| Fetched files | `scans/<project>/<env>/<scanId>/files/<path>` | raw server content, plus `findings.json` (scan --fetch) and `fetched.jsonl` (`ihadrop fetch`: `{at, path, result, categories}`) |
| Accepted findings | `scans/<project>/<env>/accepted.json` | never pruned |
| Backups | `backups/<project>/<env>/<id>/` | server copies of overwritten/deleted files, `manifest.json`, `journal.jsonl`; `backups/<project>/deploys.jsonl` is the deploy history used for range suggestions |

Ids are local-time timestamps `YYYY-MM-DD_HHMMSS`. A run's log id (when it started) differs from the id of the audit or scan it saved (when the result was written); the `end` event of the log names it (`auditId`, `scanId`). `audit --scan` stores the scan under the audit's id.

## Reading results

**Audit categories**: `older` (server has a version from this path's history on the deployed branch: an undeployed change, shown with the commit that introduced it), `off-branch` (version from a commit not in `origin/<branch>`: hotfix from an unmerged branch or a feature deployed from elsewhere; listed with up to 3 containing branches/tags and the date of the last change on the deployed branch, so you can tell which side is newer - deploying the branch overwrites it either way), `foreign-change` (git never saw this content: edited on the server), `missing`, `server-only` (not in repo, not ignored), `eol-only` (CRLF vs LF only), `unreadable`, `link`. Counted only: `same`, `ignored`, `excluded`. Directories with 5+ files of one category are one line in the report but every path is in the audit file.

Typical help: group `foreign-change` and `off-branch` by directory and origin commit, then decide per group:
- `off-branch` with `origin.date` newer than `refDate`: the server runs a newer version than the deployed branch, and deploying would regress it. Its content is already in git, so nothing needs fetching: bring the commit in. Check its scope with `git show --stat <commit>` and prefer a cherry-pick onto a branch from the deployed branch over merging the containing branch (those are often long-lived env branches far from it).
- `off-branch` or `older` with the deployed branch newer: the server is stale, a deploy fixes it.
- `foreign-change` and `server-only`: only here the server has content git does not, so `ihadrop fetch` is the way to see it before deciding.

If the audit is dominated by noise (images, cache, uploads), suggest `auditExclude` entries (audit only; scan always reads the whole webroot).

## Syncing server -> repo (mandatory security review)

When `foreign-change` / `server-only` files are brought from the server into git ("synchronizacja produkcja -> repo"), the server is **not** the source of truth: it may be compromised, and committing its state launders a backdoor into the branch so every later deploy keeps it alive. This has happened in practice: a one-line `@eval(base64_decode($_POST['Z']))` in core `images.inc.php` went into master with a 676-file sync, reviewed only by `git diff --stat`. Never again:

1. **Split before staging**: sensitive files (everything outside `modules/` and `themes/`: core, root, `config/`, `classes/`, `controllers/`, `override/`, admin dir, `.htaccess`) vs module/theme files. A change in a core file that has no commit in history is suspicious by default, all the more if the shop has a known earlier breach (look for branches/commits like "powłamaniowe", "malware", "hack").
2. **Read every sensitive diff file by file** (`git diff --cached --ignore-cr-at-eol --ignore-space-change -- <path>`), not only `--stat`. A small `+1` in an untouched core file is the classic shape of an injected line.
3. **Run the scanner before committing** and do not commit while it reports alarms you have not explained:
   ```
   python3 -I ~/.claude/skills/ihadrop/scripts/review-sync.py --staged    # or A..B / <commit>
   ```
   It lists sensitive files with real (non-whitespace) changes, structural alarms (executable in data dirs, hidden PHP, `.user.ini`, PHP in images, handler tricks in `.htaccess`) and backdoor patterns in added lines (`eval-decode`, `exec-input`, `superglobal-call`, `include-input`, `preg-e`, obfuscation). Exit 4 = alarms. Alarms in `vendor/` are often legitimate libraries: compare with the official package instead of dismissing them.
4. **Report to the user separately**: the list of sensitive changes with a one-line verdict each, and the scanner result, before proposing the commit. Debug switches controlled from outside (cookie/GET enabling `_PS_MODE_DEV_`, profiling, SQL echo) are findings too, even if not malicious.
5. **If something malicious is found**: do not commit it, do not "fix" it silently on the server. Keep the evidence (the fetched copy and its hash), restore the clean version from git history on a branch, and tell the user it is a security incident (logs, other dropped files, credentials, GDPR notification are for the security owner to decide).

**Scan**: findings are sorted by weight. Alarm categories: `changed-since-accepted`, `executable-in-data-dir`, `hidden-php`, `php-in-template-dir`, `htaccess-handler`, `user-ini`, `php-in-image`; then `suspicious-pattern`, `symlink`, `php-outside-git`, `js-outside-git`. Content patterns (`eval-decode`, `exec-input`, `superglobal-call`, `dynamic-function-names`, `xor-pack`, `include-expr`, `tilde-decode`, `filter-chain`, `xor-decode`, `binary-header`, `long-line`) come with line numbers and mostly rank findings; the structural rule (should this file be here at all) is the stronger signal. `xor-pack`, `xor-decode` and `long-line` also hit crypto libraries and minified bundles. To review a finding, read its content from `files/` - never execute, `include` or `require` it; decode obfuscation statically only. Then prepare `ihadrop scan <env> --accept <paths>` for files that legitimately belong there (whole directories work, e.g. a module installed only on the server: that is also how to cut the noise of a first scan), and tell the user plainly which files look malicious and why. Nothing on the server is cleaned by ihadrop: cleanup is a deploy from git or manual work by the user.

**Fetched files**: for a file tracked in git compare with `git show origin/<branch>:<path>` (the branch of that env in `.ihadrop.json`), or suggest an audit for its category. Gitignored files (`parameters.php`, `.env`) have nothing in git to compare with and hold secrets: warn the user when they ask for one, never quote secret values back, and remind them the copy stays in the scan folder until `prune` or until they delete it by hand.

**Failed run**: start with `ihadrop log` (latest runs and how they ended), then `ihadrop log <id>`. Common causes: `php: command not found` or empty script output → set `php` for that env; SFTP-only account → audit/scan need SSH with command execution; host key changed → hard stop by design, the user verifies it; file mode of the private config → `chmod 600`; aborted at a password prompt → the key was not used (wrong `privateKey`, encrypted key, key not authorized on the server). The consent question names the place beside the webroot while `end.scriptPath` may be inside it: that is the documented fallback, not a bug.

## When ihadrop itself is wrong

If you are working in a client project and hit a missing feature, a wrong classification or a bug in ihadrop, do not patch ihadrop from there. Write a short note for the ihadrop session (what you ran, what happened, what you expected, the run id) and give it to the user; ihadrop is developed in its own repo with its own tests.
