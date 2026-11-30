#!/usr/bin/env python3
"""Security review of changes before committing a server -> repo sync.

Reads git in the current directory only; changes nothing, never connects to a server.

Usage:
  python3 -I review-sync.py --staged        # staged changes (before commit)
  python3 -I review-sync.py A..B            # commit range
  python3 -I review-sync.py <commit>        # single commit

Output: sensitive files (outside modules/ and themes/) with real changes to read
diff by diff, structural alarms and backdoor patterns in added lines.
Exit code: 0 no alarms, 4 alarms, 2 usage error.
"""
import re
import subprocess
import sys

DATA_DIRS = ("img/", "upload/", "download/", "cache/", "var/", "log/", "translations/", "mails/")
IMAGE_EXT = (".jpg", ".jpeg", ".png", ".gif", ".webp", ".ico", ".bmp", ".svg")
EXEC_EXT = (".php", ".phtml", ".php3", ".php4", ".php5", ".php7", ".phar", ".pht", ".inc")

DECODERS = r"(base64_decode|gzinflate|gzuncompress|gzdecode|str_rot13|convert_uudecode|hex2bin|strrev|rawurldecode)"
INPUT = r"\$_(POST|GET|REQUEST|COOKIE|SERVER|FILES)\b|\$GLOBALS\s*\[|getallheaders|php://input"
EXECS = r"\b(eval|assert|create_function|system|exec|shell_exec|passthru|popen|proc_open|pcntl_exec)\s*\("

PATTERNS = [
    ("eval-decode", re.compile(r"\b(eval|assert|create_function)\s*\(.*" + DECODERS, re.I)),
    ("exec-input", re.compile(EXECS + r".*(" + INPUT + r")", re.I)),
    ("eval-any", re.compile(r"(?<![\w>:$])@?\s*eval\s*\(", re.I)),
    ("superglobal-call", re.compile(r"\$_(POST|GET|REQUEST|COOKIE)\s*\[[^\]]+\]\s*\(", re.I)),
    ("dynamic-call-input", re.compile(r"\$\w+\s*=\s*(" + INPUT + r").*;\s*\$\w+\s*\(", re.I)),
    ("include-input", re.compile(r"\b(include|require)(_once)?\b[^;]*(" + INPUT + r")", re.I)),
    ("preg-e", re.compile(r"preg_replace\s*\(\s*['\"](.).*\1[a-z]*e[a-z]*['\"]", re.I)),
    ("write-input", re.compile(r"(file_put_contents|fwrite|move_uploaded_file)\s*\(.*(" + INPUT + r")", re.I)),
    ("hex-escapes", re.compile(r"(\\x[0-9a-f]{2}){8,}", re.I)),
    ("chr-chain", re.compile(r"(chr\s*\(\s*\d+\s*\)\s*\.\s*){5,}", re.I)),
    ("long-base64", re.compile(r"['\"][A-Za-z0-9+/=]{300,}['\"]")),
]


def git(*args):
    r = subprocess.run(["git", *args], capture_output=True, text=True, errors="replace")
    if r.returncode != 0:
        sys.stderr.write(r.stderr)
        sys.exit(2)
    return r.stdout


def diff_args(target):
    if target == "--staged":
        return ["--cached"]
    if ".." in target:
        return [target]
    return [target + "^!"]


def sensitive(path):
    return not path.startswith(("modules/", "themes/"))


def main():
    if len(sys.argv) != 2 or sys.argv[1] in ("-h", "--help"):
        print(__doc__)
        sys.exit(2)
    base = diff_args(sys.argv[1])
    ws = ["--ignore-cr-at-eol", "--ignore-space-change"]

    status = {}
    for line in git("diff", "--name-status", "--no-renames", *base).splitlines():
        st, path = line.split("\t", 1)
        status[path] = st[0]

    real = {}
    for line in git("diff", "--numstat", "--no-renames", *ws, *base).splitlines():
        add, dele, path = line.split("\t", 2)
        real[path] = (add, dele)

    alarms = []

    # structural
    for path, st in status.items():
        if st == "D":
            continue
        low = path.lower()
        name = low.rsplit("/", 1)[-1]
        if low.endswith(EXEC_EXT) and (low.startswith(DATA_DIRS) or "/views/img/" in low or "/uploads/" in low):
            blob = _blob(base, path)
            guard = name == "index.php" and len(blob) < 3000 and b"Location" in blob and b"exit" in blob
            if not guard:
                alarms.append((path, "executable-in-data-dir", ""))
        if name.startswith(".") and low.endswith(EXEC_EXT):
            alarms.append((path, "hidden-php", ""))
        if name == ".user.ini" or name == "php.ini":
            alarms.append((path, "user-ini", ""))
        if low.endswith(IMAGE_EXT):
            blob = _blob(base, path)[:65536]
            if b"<?php" in blob or b"<?=" in blob:
                alarms.append((path, "php-in-image", ""))

    # patterns in added lines
    cur = None
    for line in git("diff", "-U0", "--no-renames", *ws, *base).splitlines():
        if line.startswith("+++ "):
            cur = line[6:] if line.startswith("+++ b/") else None
            continue
        if not cur or not line.startswith("+") or line.startswith("+++"):
            continue
        text = line[1:]
        low = cur.lower()
        if low.endswith(".htaccess") and re.search(r"(AddHandler|SetHandler|AddType\s+application/x-httpd|auto_prepend_file|auto_append_file)", text, re.I):
            alarms.append((cur, "htaccess-handler", text.strip()[:160]))
            continue
        if not low.endswith(EXEC_EXT + (".tpl", ".twig", ".js", ".html")):
            continue
        for name, rx in PATTERNS:
            if rx.search(text):
                alarms.append((cur, name, text.strip()[:160]))
                break

    # report
    sens = [(p, status[p], real.get(p, ("0", "0"))) for p in sorted(status) if sensitive(p)]
    sens_real = [s for s in sens if s[2] != ("0", "0")]
    print("== Sensitive files (outside modules/ and themes/) - read each diff:")
    if not sens_real:
        print("   no changes beyond line endings and whitespace")
    for p, st, (a, d) in sens_real:
        print(f"   {st} {p}  (+{a} -{d}, whitespace ignored)")
    noise = len(sens) - len(sens_real)
    if noise:
        print(f"   ({noise} sensitive files differ only in line endings or whitespace)")

    only_ws = sum(1 for p in status if p not in real or real[p] == ("0", "0"))
    print(f"\n== Files: {len(status)}, whitespace/line endings only: {only_ws}")

    print("\n== Alarms:")
    if not alarms:
        print("   none")
    vendor = 0
    for path, kind, snippet in alarms:
        tag = " [vendor]" if "/vendor/" in path else ""
        vendor += bool(tag)
        print(f"   {kind:22} {path}{tag}")
        if snippet:
            print(f"   {'':22} {snippet}")
    if vendor:
        print(f"\n   {vendor} alarm(s) in vendor/: compare with the official package, do not dismiss blindly.")
    sys.exit(4 if alarms else 0)


def _head(target):
    return target.split("..", 1)[1] if ".." in target else target


def _blob(base, path):
    ref = ":" if base == ["--cached"] else _head(sys.argv[1]) + ":"
    return subprocess.run(["git", "show", ref + path], capture_output=True).stdout


if __name__ == "__main__":
    main()
