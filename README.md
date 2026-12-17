# ihadrop

Drift-aware file deployment from git to servers over SFTP, FTPS and FTP.

After a merge, ihadrop takes the files changed in a commit range, fetches their current versions from the server and classifies each one: ready to upload, already deployed, new, to delete, or **drift** (the server file matches neither the version before nor after the change). Nothing is written until a human reviews the result and confirms. Overwritten files are backed up locally, uploads are verified, and every deployment can be rolled back.

Status: implemented: SFTP, FTPS and FTP, `ihadrop <env> [range]`, `ihadrop rollback`, `ihadrop log`, `ihadrop audit` and the security scan `ihadrop scan` (SSH only), the configuration wizard (`ihadrop init`, `ihadrop env add`), en/pl. A UI is later. Polish version: [README.pl.md](README.pl.md).

Early version (0.1): used on real servers, tested on Linux; Windows is not tested yet.

## Install

Node 22 or newer and `git` are required.

```
npm install -g github:tiacocstoe/ihadrop
```

## Commands at a glance

Run them in the repository of the project (`--all` variants and `--help` work anywhere).

```
ihadrop                              # environments of this project
ihadrop init                         # create the configuration (wizard)
ihadrop env add [name]               # add an environment (wizard)
ihadrop <env> [range]                # deploy a commit range (A..B or one commit; none = suggested from the local log)
ihadrop rollback                     # list backups
ihadrop rollback <id|env/id>         # roll a deployment back
ihadrop log [id]                     # run logs, or one run step by step
ihadrop audit [env]                  # list audits, or compare the server with git (SSH)
ihadrop audit <env> --scan           # audit and security scan in one run (SSH)
ihadrop scan [env]                   # list scans, or scan the server for files that should not be there (SSH)
ihadrop scan <env> --accept <path>   # accept flagged files of the last scan (offline; --unaccept undoes)
ihadrop fetch <env> <path>...        # download only these files from the server (SSH)
ihadrop prune [--all] [...]          # clean up local data (preview, then y/N)
ihadrop config logs on|off [--all]   # run logs for this project or all projects
ihadrop --help | --version
```

Details for each are in the sections below. At any question, `Esc` (like Ctrl+C) aborts the run.

## Configuration

Two files. Secrets never go to the repository. The quickest way to create them is the wizard (next section); this section describes the files themselves.

### Wizard

```
ihadrop                   # list the environments of this project (or say to run init)
ihadrop init              # new project: project file, private file, first environment
ihadrop env add [name]    # another environment in an existing project
```

Both run only in a terminal. The wizard suggests values (project name from the directory, `exclude` from the repo, branch, SSH key), asks for the rest, shows a summary and offers a connection test (host key or certificate confirmation as in a deploy, webroot check; nothing is written to the server). Nothing is saved until you agree. It never overwrites an existing environment, and a password typed in the `password` question (FTP/FTPS) is the only password it stores, in the private file with mode 600.

Example session (`...` marks prompts and output left out here; Enter takes the value in brackets):

```
$ ihadrop init
Project name [example-shop]:
...
Environment name [prod]: stage
Protocol (sftp, ftps or ftp) [sftp]:
Host: stage.example.com
Port [22]:
Webroot on the server (absolute path): /var/www/example
Branch this environment is deployed from [main]: develop
Site URL (- for none): https://stage.example.com
Username: deploy
Private key file (- for none: ssh agent, or the passphrase asked at every run) [~/.ssh/id_ed25519]:
...
Test the connection now (connects, checks the webroot, changes nothing)?
Choose [y] yes, [n] no: y
...
Connected to stage.example.com; /var/www/example exists and is a directory.
Write the configuration files?
Choose [y] yes, [n] no: y
Saved the environment "stage".
  project config: /home/user/example-shop/.ihadrop.json
  private config: /home/user/.config/ihadrop/example-shop.json
  .ihadrop.json was added to .git/info/exclude.
Next: ihadrop stage
Compare the server with the repository first: ihadrop audit stage
```

The project file is for now kept local: the wizard adds `.ihadrop.json` to `.git/info/exclude` instead of committing it. Environments are edited by hand (or later in the UI).

**Project file** `.ihadrop.json` in the repo root (see `.ihadrop.example.json`):

```json
{
  "project": "example-shop",
  "localRoot": ".",
  "exclude": ["var/**", "*.log"],
  "environments": {
    "stage": {
      "host": "stage.example.com",
      "port": 22,
      "webroot": "/var/www/example",
      "branch": "stage",
      "url": "https://stage.example.com"
    },
    "prod": {
      "host": "example.com",
      "webroot": "/var/www/example",
      "branch": "main",
      "confirmWord": "prod"
    }
  }
}
```

`localRoot` is the repo directory that maps to the webroot, `branch` is the only branch you may deploy to that environment from, `confirmWord` defaults to the environment name, `url` is used in reminders. An environment cannot be named like a command: `rollback`, `log`, `audit`, `init`, `env`, `prune`, `config`, `scan` or `fetch`. Always excluded, on top of `exclude`: `.ihadrop.json`, `.gitignore`, `.gitattributes`, `.gitmodules` (at any depth) and, in the root, `.gitlab-ci.yml`, `.github/`, `.gitlab/`.

**Private file** `~/.config/ihadrop/<project>.json` (`$XDG_CONFIG_HOME/ihadrop/` if set; `%APPDATA%\ihadrop` on Windows), named after `project`:

```json
{
  "language": "en",
  "environments": {
    "stage": {
      "username": "deploy",
      "privateKey": "~/.ssh/id_ed25519"
    }
  }
}
```

```
chmod 600 ~/.config/ihadrop/example-shop.json
```

ihadrop refuses to run when the private file is readable by others, or when the project file contains a secret field. SFTP logs in with `privateKey` first (asks for the passphrase if the key is encrypted, and says so when it was wrong), then the SSH agent, then the password from `passwordCommand` (see [Password from a password manager](#password-from-a-password-manager-passwordcommand)), then an interactive password prompt, but only if the server offers password or keyboard-interactive login. A `password` stored in the private file is not allowed for SFTP; typing it at the prompt or taking it from `passwordCommand` is fine, a key is recommended. `~/.ssh/config` is not read: host, port, user and key come only from the ihadrop config. `host` and `port` can be overridden per environment. `allowNonInteractive` (see `--answers`) is allowed only here.

When a config file is missing or incomplete, the error names the file and the missing environment or field and shows a template to copy. An unknown key in either file (for example a misspelled `exclude`) is an error, never silently ignored.

Unknown server host keys are shown with their fingerprint and added to `~/.ssh/known_hosts` only after you accept. A changed key is a hard stop. Like OpenSSH, a host already in known_hosts may only use the key types listed there; if it offers none of them, that is a hard stop too, never a new prompt.

### FTP and FTPS

For hostings without SFTP, set `protocol` in the environment:

```json
"prod": { "protocol": "ftps", "host": "ftp.example.com", "webroot": "/public_html", "branch": "main", "connections": 3 }
```

- `ftps` (recommended) is FTP with explicit TLS (`AUTH TLS`); the port defaults to 21. A server without TLS is an error: ihadrop never falls back to plain FTP by itself.
- `ftp` sends the password and the files unencrypted; every connection prints a warning. Use it only when the server has nothing else.
- `webroot` is the path as the FTP server shows it. On shared hosting that is usually relative to the FTP account's home, for example `/public_html` or `/domains/example.com/public_html`, not the full server path.
- `connections` (1-10, default 3) is how many FTP connections work in parallel. When the server allows fewer (for example another FTP client is connected), ihadrop works with the ones it got and says so; lower the value if that repeats.
- The private file may hold `password` for `ftp`/`ftps` (the file must be `chmod 600`), or `passwordCommand` instead (not both). Without either ihadrop asks once per run. `privateKey` is not used by FTP and is an error there.
- FTPS certificates: a certificate trusted by the system with a matching name is accepted silently. Otherwise ihadrop shows it (name, issuer, validity, fingerprint, why it is not trusted) and asks; an accepted one is remembered in `known_certs` next to the private files (`~/.config/ihadrop/known_certs`). A trusted certificate issued for another name (typical on shared hosting, made for the hosting server's name) is remembered by that name, so renewals pass without questions; setting `host` to the name on the certificate avoids the question entirely. A self-signed certificate is remembered by its fingerprint. For a remembered host, any certificate that matches none of its entries (another fingerprint, another name, or a switch between a trusted and a self-signed one) is a hard stop, never a question. If the change is expected, remove that host's line from `known_certs`. Data connections must present the same certificate as the control connection (or resume its TLS session).
- Some FTP servers do not report file permissions or do not allow `SITE CHMOD`: then existing files keep whatever the server gives, new files get the server default and ihadrop says so once.
- A server that does not announce UTF-8 names cannot be given paths with non-ASCII characters: such files are listed as skipped (upload them by hand), the rest is deployed.
- `ihadrop audit` needs SSH command execution and does not work over FTP.

### Password from a password manager (`passwordCommand`)

For a server that takes only a password (first ask the hosting whether a key can be added), the private file can name a command that prints the password, so that it is not typed at every run and not stored by ihadrop:

```json
"prod": { "username": "deploy", "passwordCommand": ["pass", "show", "hosting/prod"] }
```

- Works for `sftp`, `ftp` and `ftps`; not together with `password`. Allowed only in the private file.
- The value is the program and its arguments as a JSON array. It is started without a shell: no variables, quotes, globs or pipes; `~/` is expanded in the program path only.
- The password is the first line of the command's standard output (a trailing `\r` is dropped, spaces are kept). The command keeps the terminal for its own questions (a GPG passphrase, unlocking a vault) and for its error messages.
- When it runs: for SFTP only after the key and the agent did not work and only if the server offers a password login; for FTP before the first connection, once per run.
- A failing command (non-zero exit, program not found, empty first line) and a password the server refuses each print a notice, and then ihadrop asks for the password as usual (without a terminal the run stops). The run log records that the password came from the command, never the password or the command's output.
- Examples:
  - `pass` (Linux, also without a desktop): `["pass", "show", "hosting/prod"]`. `gpg-agent` remembers the GPG passphrase for `default-cache-ttl` seconds (extended on use, up to `max-cache-ttl`), set in `~/.gnupg/gpg-agent.conf`, so you type it once every few hours.
  - Bitwarden CLI: `["bw", "get", "password", "<item id>"]` after `bw unlock` (the session from `BW_SESSION` is inherited).
  - libsecret: `["secret-tool", "lookup", "service", "ihadrop-prod"]` (needs a running keyring, usually a desktop session).
  - macOS Keychain: `["security", "find-generic-password", "-w", "-s", "ihadrop-prod"]`.
  - Windows: a `.cmd`/`.bat` file (for example `bw` installed with npm) cannot be started without a shell; use an `.exe`, for example `["pwsh", "-NoProfile", "-Command", "Get-Secret ihadrop-prod -AsPlainText"]` (SecretManagement module).
- The command runs as you; whoever can edit your private file can change it, the same as with `privateKey`.

## Deploying

```
ihadrop stage            # last merge HEAD^1..HEAD, or asks with a suggestion from the local log
ihadrop prod A..B        # explicit range
ihadrop prod <commit>    # a single commit
```

The default range needs `HEAD` to be a merge commit pushed to `origin/<branch>`, and the local log of deployments (`deploys.jsonl`) must either know nothing about this environment or say the last deployment ended at the merge's first parent. Otherwise ihadrop shows recent commits and asks (and says whether your local branch is behind origin, run `git pull`, or ahead, run `git push`). When the log knows the last deployment to this environment and it is an ancestor of `origin/<branch>`, the question suggests everything not yet deployed, `<last deployed>..origin/<branch>` with the number of commits: Enter takes it. If everything is already deployed, it says so. In the list of recent commits, `|` marks commits from a merged side branch (a range from one of them to a main-line commit is usually a mistake) and the last deployed commit is labelled. `q` or `Esc` aborts; without a suggestion an empty line asks again. The log is per machine: deployments made elsewhere or by hand are not in it, and the check still shows files already on the server as already deployed. The current branch must equal the environment's `branch` and the range head must be pushed. The range start must be an ancestor of its end; to go back to an older state, commit a revert and deploy it. Uploaded contents come from git objects, never from the working directory. Paths with `..`, empty segments, `\` or `:` are never deployed (listed as skipped).

1. **Check.** Every file in the range is fetched from the server and classified (8 files at a time). If the log on this machine says the last deployment to this environment ended before the start of this range, a gap warning shows how many commits lie in between: files changed only there will not reach the server with this range. The log is local, so ignore the warning if someone else deployed them. Temp files that an earlier, interrupted run left on the server are listed too (remove them by hand).
2. **Decision.** You see the target (`user@host:port webroot (env)`) and the summary, decide each drift one by one, confirm deletions, then type the confirm word (the target and the plan are shown again right above it). Anything else aborts with nothing changed.
3. **Upload.** Server versions of overwritten and deleted files are backed up locally first. Each file is re-checked right before writing, uploaded to a temp file, checked once more and renamed into place, keeping the mode of an existing file. A file changed on the server meanwhile is put to you (`o` overwrite, `s` skip, `q` quit). A symlink on the server is never followed or replaced (it is reported as drift). If the connection to the server is lost, the run stops at once: the report says so first, lists the files that may have changed (check them by hand) and the ones not attempted. Note: temp file + rename creates a new file, so a replaced file gets the SFTP user as owner and loses hard links and ACLs it had; only the permission bits are carried over. A deployment is not atomic across files: each file is replaced on its own, so during the upload (or after a failure) the site can briefly run a mix of old and new files.
4. **Verify.** Every uploaded file is downloaded and compared, every deleted file must be gone. A line announces this stage and a counter (`verifying 1200/8141`) shows how far it is; with thousands of files it can take many minutes. Reminders (module upgrade, clear cache) are printed. PHP OPcache may keep serving the old code for a while: reset it if your server does not revalidate files. Each run is also appended to the log `deploys.jsonl` next to the backups (it is not printed).

### Drift

For each drift file you choose: `d` diff (server vs base, server vs target), `o` overwrite, `s` skip, `q` quit (abort everything, also `Esc`). The keys are the same in every interface language (only the labels are translated). There is no default answer. Skipped files are left alone and reported. The diffs ignore a CR at the end of a line; when the line endings differ as well, a line above the diffs says so.

A text file that differs from the base or the target version only in line endings (CRLF vs LF, compared after turning CRLF into LF on both sides, as the audit does) is not asked about: it gets the target version, backed up like any overwrite (a file deleted in git joins the deletions to confirm). The check lists these files apart, the plan above the confirm word gives their number and the report ends with "Overwritten N file(s) that differed only in line endings". A file is text when its first 8000 bytes have no NUL byte (git's rule).

Exit codes: 0 done or nothing to do, 1 error or failed run, 2 usage error, 3 aborted.

## Rollback

```
ihadrop rollback                  # list backups of this project
ihadrop rollback stage/2026-11-15_120000
ihadrop rollback 2026-11-15_120000   # only when the id is unique across environments
```

The deploy report prints the exact command. Rollback restores overwritten files, removes new ones and re-creates deleted ones (with the permission bits they had), with the same check, decision, upload and verify steps. It also works for a failed or interrupted run: `manifest.json` is written before the first change and at the end, and every file's outcome is appended to `journal.jsonl` in the backup directory as it happens (both synced to disk); the check skips files still in their pre-deploy state. Note: rolling back an interrupted run after a successful re-run also reverts the files the re-run uploaded (they are always shown and need your confirmation). Files that cannot be restored (backup copy missing) are shown before any question and in the plan line; such a rollback ends as failed. The backup's environment and host must match the current configuration, and the webroot must be the one used for the backup, otherwise it refuses. Backups live in `~/.local/share/ihadrop/backups/<project>/<env>/<id>/` (`$XDG_DATA_HOME` if set). They contain copies of server files (configuration, maybe secrets): keep that directory private. Clean up with `ihadrop prune` (see "Local data").

## Run log

```
ihadrop log                       # runs of this project, newest first, with how each ended
ihadrop log 2026-11-15_120000     # what one run did, step by step
```

Every deploy, rollback, audit and scan that got as far as reading its configuration writes a log, also a run that changed nothing, was aborted or failed: the target, the check result, every question with your answer, every file written or deleted, the start of the verification, and the end (status, changed files, errors, files not attempted, verification, backup). The final report prints the log id. Logs are written as the run goes, so a killed run shows what happened up to that point (the backup journal has the state of each file). Secrets are never logged: for a passphrase or password only the fact that it was asked is recorded; for the confirm word only whether it matched. Logs live in `~/.local/share/ihadrop/logs/<project>/` (`$XDG_DATA_HOME` if set), one JSON line per event. A log that cannot be written never stops a run; the report says so. Run logs can be switched off (`ihadrop config logs off`, see "Local data"); then a run writes no log and the report says so. An environment cannot be named `log`.

## Audit

```
ihadrop audit                     # audits of this project, newest first
ihadrop audit stage               # compare every file on the server with the repository
```

`ihadrop audit <env>` lists every file in the webroot with its hash and compares the list with `origin/<branch>` of the environment (fetched first). It needs SSH with command execution (a plain SFTP-only account or FTP is not enough; ihadrop says so and puts nothing on the server) and PHP on the server.

1. ihadrop checks that commands can be run, then asks before anything is uploaded: it shows the target, the temporary script `ihadrop-audit.php` and where it goes: beside the webroot (in its parent directory: outside the webroot, so usually not served over HTTP), or in the webroot if the parent is not writable. Either way the script refuses to run outside the PHP CLI (an HTTP request gets a 404 and nothing else), it is uploaded with mode 600 and never overwrites an existing file. The answer is `y` or `n`, with no default; anything else asks again. No means nothing reaches the server. In an answers file the key is `"auditScript": true`.
2. The script runs over SSH, reads files only and prints the list on its standard output (no file is written on the server).
3. The script is removed right away, also after an error or Ctrl+C, and its removal is checked: the report says so. If the removal cannot be confirmed, a bold red line names the path to remove by hand. The script's path is recorded locally before the upload, so the next audit or deployment to that environment warns while a left script still exists. If a file named `ihadrop-audit.php` already exists where the script would go, the audit stops without overwriting or removing it.

Two optional settings in the project file: `php` per environment (the PHP interpreter, default `php` from the server's PATH, e.g. `/usr/local/php81/bin/php` where the default one is too old) and `auditExclude` (patterns like `exclude`, only for the audit). The script skips these entries on the server already (also patterns with `*` and `?`, e.g. `modules/*/_dev`; only `**` is left to the local comparison), so large directories are not even read. For PrestaShop:

```json
{
  "auditExclude": ["/img", "/upload", "/download", "/var", "/cache"],
  "environments": { "prod": { "php": "/usr/local/php81/bin/php" } }
}
```

The report lists the files per category:

- **older version from the repository**: the server has a version of the file that is in the git history of that path (a change not deployed); shown with the commit that made that version (the oldest plain commit with it, a merge only when no other commit has it), its date and subject. History is read from branches, remote-tracking branches and tags (not the stash).
- **version from a branch not merged into the deployed one**: like the above, but the commit is not in `origin/<branch>` (a hotfix from a branch never merged, a feature deployed from another branch). It may be newer or older than the branch's version; deploying the branch would overwrite it either way. Shown with up to three branches or tags that contain the commit and the date of the path's last change in `origin/<branch>`, so you can tell which way it goes. Audits saved before this category show such files as older, with the mark "version from another branch, not merged into origin/<branch>".
- **changed outside the repository**: a version git has never seen.
- **missing on the server**, **only on the server** (not in the repository and not ignored by it), **only line endings differ** (CRLF vs LF), **unreadable** on the server, **symlink** (not compared). Repository files below a server directory that is a symlink or cannot be read are listed under that category with the directory's name, not as missing.
- A directory whose files (at least 5) all fall in the same one of the categories changed outside, missing, only on the server and line endings is shown as one line (`modules/extra/ (whole directory, 612 files)`); the audit file keeps every path.

If the script fails, the report shows its exit code, its error output and the end of its standard output. An empty output usually means `php` on the server is not the PHP CLI binary (e.g. `php-cgi`): set `php` for the environment. If the comparison itself fails (a git error), the file list from the server is already saved in the audit file named in the error, so nothing has to be uploaded again to look at it.
- Only counted: **same as the repository**, **ignored by the repository** (`.gitignore`, checked with `git check-ignore`), **excluded** (`exclude`, `auditExclude` and the built-in exclusions).

Every audit is saved in `~/.local/share/ihadrop/audits/<project>/<env>/<id>.json.gz` (gzip; older audits may be plain `.json`, both are read; `$XDG_DATA_HOME` if set; directory 700, file 600) and logged like a deployment (`ihadrop log`). An environment cannot be named `audit`. Exit codes: 0 done, 1 failed, 3 aborted (also when you answer no). A plain audit ends with when the environment was last scanned (see below) and the command.

## Security scan

```
ihadrop scan                          # scans of this project, newest first
ihadrop scan stage                    # scan the server
ihadrop scan stage --fetch            # scan, then download the flagged files for review (asks first)
ihadrop fetch stage tools/info.php override/classes/x.php   # no scan: download only these files (asks first)
ihadrop scan stage --since 30d        # "recently changed" looks back 30 days (default 14)
ihadrop scan stage --accept img/p modules/ours/x.php   # accept flagged files of the last scan
ihadrop scan stage --unaccept img/p   # remove them from the accepted list
ihadrop audit stage --scan            # audit and scan in one run (one upload, one pass over the files)
ihadrop audit stage --scan --fetch    # the same, with the download of the flagged files
```

`--accept` and `--unaccept` take the paths as arguments; a path that starts with `-` needs `--` before it (`ihadrop scan stage --accept -- -odd.php`).

The audit only compares the files git tracks. Attackers hide files exactly where it does not look: ignored files, `img/`, `upload/`, `cache/`, backups in the admin directory. The scan answers "which files on the server have no business being there, or look malicious". It cannot promise to find every infection: it relies mostly on structural rules (does this file belong here), content patterns only decide the order. Every report says what it did not check.

It uses the same temporary script as the audit, with the same safeguards (SSH with command execution, consent, removal always checked). Before the upload it asks for the mode: `[f]` fast (default, Enter: names, extensions, the content of PHP, JS, `.htaccess` and other text files up to 1 MB) or `[d]` deep (also the content of images of any size; slower, it loads the server disk). In an answers file: `"scanMode": "fast"` or `"deep"`. The whole webroot is scanned, also the directories in `exclude` and `auditExclude`. Code that is in git and identical to it is never reported (that is the audit's job).

The rules in plain words:

- **PHP in a data directory**: a PHP file (`.php .phtml .phar .php3-8 .phps .inc`, also `x.php.jpg`) in `img/`, `upload/`, `download/`, `cache/`, `var/`, `mails/`, `translations/`, the admin `backups/import/export` or `modules/*/logs`.
- **Hidden PHP file** (name starting with a dot, e.g. `.defense.php`; `.php-cs-fixer.php`, `.php-cs-fixer.dist.php` and `.phpstorm.meta.php` excepted) and **PHP in a template directory** (`<admin>/themes/`, `themes/*/templates/`, `modules/*/views/templates/`, which hold only templates), outside git.
- **.htaccess that makes files run as PHP** (PHP mapped to non-PHP extensions, `SetHandler`/`ForceType` php outside a block restricted to PHP files, `php_value auto_prepend_file`/`auto_append_file`), **.user.ini** with `auto_prepend_file`/`auto_append_file`, **PHP code inside an image** (deep mode).
- **Suspicious code patterns**: `eval` on decoded data, commands run with request input, functions called from request input, built function names, XOR-packed strings, strings decoded with a byte XOR next to `base64_decode`, `include`/`require` on a decoded expression or a `php://`/`data://` stream, `~` on decoded text or on a hex-escaped string, `php://filter` chains that decode, a PHP file that starts like a ZIP, gzip or image (a polyglot), very long lines.
- **PHP or JS file outside git** anywhere in the webroot (generated cache directories and PrestaShop's standard redirecting `index.php` excepted), **symlinks** in data directories or with PHP names (a symlink that git tracks is never reported; other symlinks are only counted). Nested `.git` directories are scanned, only the root `.git` is skipped.
- **Recently changed**: code outside git or different from it changed in the last 14 days (`--since`), grouped by day, to find the rest of what was dropped the same day.

Findings are listed worst first, with their categories, patterns with line numbers, date and size; a directory of at least 5 files of one category without patterns is one line. Nothing on the server is changed or removed: clean up by deploying from git or by hand. The scan is saved in `~/.local/share/ihadrop/scans/<project>/<env>/<id>.json.gz` (also by `audit --scan`, with the audit's id) and covered by `ihadrop prune`.

**Accepted files.** A file outside git that belongs there (a module installed on the server, a payment library) can be accepted: `ihadrop scan <env> --accept <path|directory>...` takes the matching findings of the last saved scan, shows them and asks `[y/N]` (a terminal only, no connection). Later scans skip an accepted file while its hash stays the same; a changed one is reported as **changed since accepted** (top weight), a vanished one is noted. A finding without a hash (an image, for example) cannot be accepted. The list is `accepted.json` in the scans directory of the environment; `prune` never deletes it.

**Review by an AI assistant.** After a scan with findings the report ends with the next step: `ihadrop scan <env> --fetch` downloads the content of the flagged files (only those, never accepted ones, images only with PHP inside, at most 5 MB each, never through a symlink), after showing the list and asking with the count and size. When nothing qualifies (only images without PHP, symlinks or files over 5 MB), nothing is asked. With `audit --scan --fetch` in a terminal the scan part and the download question come before the audit report. They land in `~/.local/share/ihadrop/scans/<project>/<env>/<id>/files/` (700/600) beside `findings.json`. Show that folder and `findings.json` to your AI assistant (or read them yourself), then accept the legitimate files with `--accept`. The content is always read from the server, never from git. An answers file never downloads.

**Single files.** `ihadrop fetch <env> <path>...` downloads only the named files, without scanning again: e.g. a file the audit reported as changed outside the repository, or one next to a finding. Paths are relative to the webroot (a leading `./` or the full webroot path is accepted), at most 50 at once, and need not be findings. It needs a saved scan of the environment: the files go into that scan's folder (`<id>/files/`), and each one's outcome is appended to `<id>/fetched.jsonl`. Before connecting it shows every path with its categories in that scan (or "not a finding of that scan") and asks `[y/N]`. Nothing is uploaded or run on the server, only read, with the same rules as above (regular files only, never through a symlink, at most 5 MB); a file already in the local folder is kept, not overwritten. SFTP only, terminal only (not with `--answers`). Any regular file inside the webroot can be named, also configuration with secrets (e.g. `app/config/parameters.php`): keep the data directory private. Logged as a download run (`ihadrop log`); exit code 0 done, 3 declined or aborted. An environment cannot be named `fetch`.

Exit codes: 0 done without findings, 4 done with findings (for scripts), 1 failed (also when the script could not be removed), 3 aborted or interrupted (also a download cut short: it is incomplete). With `audit --scan` the worse of both parts counts, in the order 1, 3, 4, 0.

What the scan does not check (also listed in every report): the database (skimmers in the shop configuration or CMS pages), anything outside the webroot (cron, `.user.ini` above it, the server configuration), code that is in git and identical to it (use `ihadrop audit`), the content of images in fast mode (in deep mode: a short `<?=` tag with fewer than 8 printable characters after it in an image), patterns split across lines, the content of text files over 1 MB (in `.htaccess` and `.user.ini` over 1 MB only handlers and `auto_prepend_file` are checked; the report lists these files) and of files with unknown extensions (only the last extension decides, so `x.php.bak` is not read), a handler inside an `.htaccess` `<FilesMatch>` block whose pattern also matches a non-PHP name (the block is judged "PHP only" from a fixed set of test names, so an anchored pattern listing a PHP name and a non-PHP name may hide it), FIFOs and sockets (no record, not reported), whether `xor-pack`, `xor-decode` and `long-line` hits are real (crypto libraries and minified bundles outside git trigger them too; files identical to git are never reported), and a file swapped in the short moment between its check and its download. An environment cannot be named `scan`.

## Local data

ihadrop keeps audits, scans, backups and run logs under `~/.local/share/ihadrop/` (`$XDG_DATA_HOME` if set). After every deploy, rollback, audit and scan it prints one line with the size of that directory (all projects, in total and per kind) and the commands below.

```
ihadrop prune                       # this project: preview, then one question [y/N]
ihadrop prune --all                 # all projects (works outside a repository)
ihadrop prune --logs --audits --backups --scans   # only these kinds (default: all four)
ihadrop prune --older-than 30d      # only data older than 30 days
ihadrop prune --everything          # everything in scope
ihadrop config logs off             # no run logs for this project
ihadrop config logs off --all       # no run logs for any project (use "on" to switch back)
```

- `prune` needs a terminal. It shows what it would delete or compress and how much space that frees, and changes nothing without your `y`.
- Default rule: of audits the newest per environment and the newest one with a report (a complete audit) are kept and the rest is deleted (plain `.json` audits are compressed to `.json.gz`); the 5 newest backups per environment are kept, plus any unfinished one or one that may have left temp files on the server; run logs older than 90 days are deleted; of scans the newest per environment is kept and the older ones are deleted together with their downloaded content (`<id>/files`, `findings.json`).
- Scan leftovers are deleted once they are older than an hour (with `--everything` at once): temp files of a scan being saved (`<id>.json.gz.tmp-*`) and downloaded content whose scan file is gone (the scan file was deleted by hand: ihadrop saves the scan before it downloads anything, and `prune` deletes the content before the scan file).
- With `--older-than <N>d` everything of the chosen kinds older than N days goes, except the newest audit, the newest audit with a report, the newest scan and the newest backup of each environment, and backups that are unfinished, unreadable or may have left temp files on the server. `--everything` removes that protection too and, when backups are included, asks you to type `delete` (afterwards `ihadrop rollback` has nothing to restore from).
- Never touched by `prune`, also with `--everything`: records of audit scripts left on a server, `backups/<project>/deploys.jsonl` and the accepted files list `scans/<project>/<env>/accepted.json`.
- `config logs` writes `logs` to the private project file (it must exist) or, with `--all`, to `~/.config/ihadrop/_global.json`. The project setting wins over the global one; the default is on. Backups, journals and audits are written regardless.

## Answers file (`--answers`)

Confirmations are human-only: they need a real terminal on stdin and stdout, there is no `--yes`, and redirected input is refused. The one exception is a JSON answers file:

```
ihadrop stage --answers answers.json
```

Allowed only when the environment has `"allowNonInteractive": true` in the private file, or the host is `localhost`, `127.0.0.1` or `::1`. Otherwise it is refused. Every missing or unexpected answer is the safe choice (abort, do not delete, reject the host key).

Careful: the localhost exemption looks only at the configured host. An SSH tunnel to a real server (`ssh -L 2222:server:22`, host `127.0.0.1`) gets it too, and the shared project file can set `host` to `localhost`. Use answers files with tunnels only on purpose, and enable `allowNonInteractive` deliberately, per environment:

```json
{
  "range": "A..B",
  "hostKeyFingerprint": "SHA256:...",
  "confirmWord": "stage",
  "confirmDeletes": true,
  "drift": { "path/to/file.php": "overwrite" },
  "concurrent": { "path/to/other.php": "skip" }
}
```

## Language

Messages are English or Polish. Order of precedence: `language` in the private file (`en` or `pl`), then `LC_ALL`, `LC_MESSAGES`, `LANGUAGE` (its first entry), `LANG` (anything starting with `pl` selects Polish).

## Interrupting

The first Ctrl+C (or `Esc` at a question) aborts the run cleanly: nothing more changes on the server. No new file is started, a file whose upload is under way is not put in place (its temp file is removed), and every file left as it was is listed as not attempted. Only a change already sent to the server (a rename or a delete in progress) completes. What was changed before a Ctrl+C during the upload is still verified. Ctrl+C during the verification stops only the verification: the files are already in place, the report says how many were verified and the run ends as aborted (exit code 3), so it does not count as the last deployment when the default range is suggested. To finish the check, run the same range again: files already in place are reported as deployed and not uploaded again. The same happens after `q` at a question about a file changed meanwhile, when the connection is lost, or after an unexpected error. A closed terminal (SIGHUP) or SIGTERM is handled the same way. A second Ctrl+C is an emergency exit: the process dies at once and may leave `*.ihadrop-tmp-*` files on the server. Their names are recorded in the backup's journal before the upload, so the next run for that environment lists the ones still there. Ctrl+C while connecting or logging in ends the attempt at once.

## Troubleshooting and limits

- `IHADROP_DEBUG=1 ihadrop ...` prints the stack trace of an unexpected error.
- `privateKey` must be an absolute path or start with `~/`. On Windows the OpenSSH agent (`\\.\pipe\openssh-ssh-agent`, or `SSH_AUTH_SOCK` when set) is tried first, then Pageant; this is not tested on Windows yet.
- Up to 4 files are uploaded at a time (the check and the verification read 32 at a time over SFTP; over FTP up to 8, and never more than there are `connections`). Questions to you, progress lines and the backup journal stay one at a time, and a file inside a path that another file in the run also touches (`x` and `x/y`) waits for it.
- A file is replaced through a temp file in the same directory, so the SFTP user needs write permission on the directory, not only on the file.
- Rollback refuses when the environment's host differs from the one in the backup. If the host was renamed (same server), set the old `host` for that environment in the private file for the rollback.
- A drift diff longer than 400 lines per side is cut on screen.
- A server path where a directory was replaced by a file (or the other way round) is not handled specially: it shows as drift or as an error, never silently overwritten.
- The executable bit is never set by ihadrop: a new file gets the server's default mode and an existing file keeps its mode. A file that became executable in git in the deployed range is listed in the check and again in the reminders after the upload: run `chmod +x` on the server yourself.
- One server file that cannot be read stops the whole check (nothing is changed); fix the permission and run again.
- Backup copies are stored under the file's path: on a case-insensitive local filesystem (Windows, macOS default) two server files differing only in letter case would share one backup copy. Avoid such names.

## Claude Code skill

`skill/SKILL.md` teaches Claude Code to work with ihadrop in any project: command syntax, where local data lives and how to read it, what audit and scan categories mean. Claude prepares commands and you run them: the skill forbids it to connect to servers or get around confirmations. Install: `ln -s <repo>/skill ~/.claude/skills/ihadrop`.

## Tests

```
npm test                    # unit tests, no network
npm run test:integration    # SFTP, FTP/FTPS, audit and CLI end-to-end tests
```

Integration tests need Docker. They start `atmoz/sftp` on `127.0.0.1:2222`, an ssh+php container on `127.0.0.1:2223` and vsftpd with TLS on `127.0.0.1:2121` (passive ports 21100-21110), all bound to `127.0.0.1` only, use temp HOME and XDG directories, and remove the container afterwards. Never point tests or experiments at a real server.

## License

MIT, see [LICENSE](LICENSE).
