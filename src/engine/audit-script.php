<?php
/*
 * ihadrop audit script - temporary, uploaded and removed by "ihadrop audit". If you find it on a server, a run was interrupted: it is safe to delete. https://github.com/tiacocstoe/ihadrop
 */
if (PHP_SAPI !== 'cli') { http_response_code(404); exit(1); }
// Warnings and errors go to stderr, never into the manifest on stdout.
ini_set('display_errors', 'stderr');

define('IHADROP_CHUNK', 1048576);
// Scan mode: images are read in chunks of this size, overlapping by 4 bytes
// so that "<?php" split between two chunks is still found.
define('IHADROP_SCAN_CHUNK', 65536);
// Text files larger than this are not read for content patterns.
define('IHADROP_TEXT_LIMIT', 1048576);
// .htaccess and .user.ini over IHADROP_TEXT_LIMIT are still checked for
// handlers and auto_prepend_file, line by line; longer lines are cut to this.
define('IHADROP_LINE_LIMIT', 65536);
// A standard PrestaShop index.php is short; larger ones are never recognized.
define('IHADROP_STD_INDEX_LIMIT', 8192);

/**
 * Writes to stdout. PHP CLI ignores SIGPIPE, so when nobody reads any more
 * (Ctrl+C, timeout, dropped link) fwrite fails quietly: stop right away
 * instead of scanning the rest of the webroot. PHP < 7.4 returns 0, not false.
 */
function out($s)
{
    $n = @fwrite(STDOUT, $s);
    if ($n === false || $n < strlen($s)) {
        exit(3);
    }
}

/** An argument error: on stdout as a manifest record and on stderr for the human. */
function fail_args($msg)
{
    @fwrite(STDERR, 'ihadrop-audit: ' . $msg . "\n");
    out("E\0\0" . $msg . "\0");
    exit(2);
}

/**
 * Pass over a file in chunks, handing each CRLF-normalized piece to $cb.
 * A "\r" at the end of a chunk is held back until the next chunk is known.
 * Returns false when the file cannot be read.
 */
function walk_norm($path, $cb)
{
    $h = @fopen($path, 'rb');
    if ($h === false) {
        return false;
    }
    $carry = '';
    while (!feof($h)) {
        $chunk = fread($h, IHADROP_CHUNK);
        if ($chunk === false) {
            fclose($h);
            return false;
        }
        $buf = $carry . $chunk;
        $carry = '';
        if ($buf !== '' && substr($buf, -1) === "\r" && !feof($h)) {
            $carry = "\r";
            $buf = substr($buf, 0, -1);
        }
        if ($buf !== '') {
            $cb(str_replace("\r\n", "\n", $buf));
        }
    }
    if ($carry !== '') {
        $cb($carry);
    }
    fclose($h);
    return true;
}

/** Counts "\r\n" pairs, raw pass of the same stream. */
function count_crlf($path)
{
    $h = @fopen($path, 'rb');
    if ($h === false) {
        return false;
    }
    $n = 0;
    $carry = '';
    while (!feof($h)) {
        $chunk = fread($h, IHADROP_CHUNK);
        if ($chunk === false) {
            fclose($h);
            return false;
        }
        $buf = $carry . $chunk;
        $carry = '';
        if ($buf !== '' && substr($buf, -1) === "\r" && !feof($h)) {
            $carry = "\r";
            $buf = substr($buf, 0, -1);
        }
        $n += substr_count($buf, "\r\n");
    }
    fclose($h);
    return $n;
}

function hash_file_raw($algo, $path, $size)
{
    $ctx = hash_init($algo);
    hash_update($ctx, 'blob ' . $size . "\0");
    $h = @fopen($path, 'rb');
    if ($h === false) {
        return false;
    }
    while (!feof($h)) {
        $chunk = fread($h, IHADROP_CHUNK);
        if ($chunk === false) {
            fclose($h);
            return false;
        }
        hash_update($ctx, $chunk);
    }
    fclose($h);
    return hash_final($ctx);
}

function hash_file_norm($algo, $path, $normSize)
{
    $ctx = hash_init($algo);
    hash_update($ctx, 'blob ' . $normSize . "\0");
    $ok = walk_norm($path, function ($piece) use ($ctx) {
        hash_update($ctx, $piece);
    });
    return $ok ? hash_final($ctx) : false;
}

// One path segment of an exclude pattern as a regex: `*` any run of
// characters but `/`, `?` one such character, everything else literal.
// The same rules as compileExclude in src/paths.js.
function segment_regex($glob)
{
    $re = '';
    foreach (preg_split('//u', $glob, -1, PREG_SPLIT_NO_EMPTY) as $ch) {
        if ($ch === '*') {
            $re .= '[^\/]*';
        } elseif ($ch === '?') {
            $re .= '[^\/]';
        } else {
            $re .= preg_quote($ch, '/');
        }
    }
    return '/^' . $re . '$/u';
}

// A name that is not valid UTF-8 never matches (preg_match returns false):
// such an entry is listed and left to the comparison.
function segment_match($re, $name)
{
    return preg_match($re, $name) === 1;
}

/*
 * Scan mode (--scan): an S record for every file of the tree, also under the
 * --skip entries (those stay out of the manifest only). Reports path, size,
 * mtime, the raw blob hash of code files and the names of matched content
 * rules with the number of the first matching line - never any content.
 */

$IHADROP_PHP_EXT = array('php', 'phtml', 'phar', 'php3', 'php4', 'php5', 'php7', 'php8', 'phps', 'inc');
$IHADROP_TEXT_EXT = array('js', 'htaccess', 'ini', 'html', 'htm', 'tpl', 'twig', 'txt', 'css', 'json', 'xml', 'svg');
$IHADROP_IMAGE_EXT = array('jpg', 'jpeg', 'png', 'gif', 'ico', 'svg', 'webp', 'bmp');

/*
 * Content patterns, matched on the whole content of a file. A pattern hits
 * where 're' first matches (reported as the line where the match starts),
 * provided 'also' matches somewhere in the file; 'fn' is a function that
 * returns the line itself (0 = no hit, false = PCRE error). 'files' says which
 * files it applies to: 'text' (every file read for content), 'php-js' (PHP
 * and JS code outside .min.js and generated directories), 'htaccess',
 * 'user-ini'. A PCRE error (backtracking or recursion limit) is reported as
 * the flag pattern-error, never as a silent miss.
 */
/*
 * No regex here may have an unbounded run followed by more pattern (like
 * "[^\n]*" then a name): without PCRE JIT (always on PHP 5.6) it backtracks
 * over long lines, hits pcre.backtrack_limit and gives a false
 * pattern-error. Such patterns are functions that combine simple matches.
 */
// A .user.ini line that prepends or appends a PHP file (flag "m" added for
// whole contents; files over IHADROP_TEXT_LIMIT are matched line by line).
define('IHADROP_RE_USER_INI', '/^[ \t]*auto_(?:prepend|append)_file[ \t]*=[ \t]*["\']?[^\s"\';]/i');
$IHADROP_PATTERNS = array(
    // eval() or assert() together with a decoder on the same line, in either
    // order: eval(base64_decode(...)), $x = gzinflate(...); assert($x), ...
    'eval-decode' => array('files' => 'text', 'fn' => 'eval_decode_line'),
    // A command execution function with request input in its arguments
    // (before the next ";"): system($_POST[...]). Methods (->exec, ::exec)
    // are not these functions.
    'exec-input' => array('files' => 'text', 'fn' => 'exec_input_line'),
    // A function called by a name taken from request input: $_REQUEST['f'](...),
    // or $f = $_GET['f']; ... $f(...) on the same line.
    'superglobal-call' => array('files' => 'text', 'fn' => 'superglobal_call_line'),
    // Function names built from the list of defined functions and a hash:
    // get_defined_functions() with crc32b or hash( in the same file.
    'dynamic-function-names' => array('files' => 'text',
        're' => '/get_defined_functions\s*\(/i',
        'also' => '/crc32b|(?<![\w>:$])hash\s*\(/i',
    ),
    // Hex-packed strings decoded with XOR: pack("H*", ...) with a ^ between
    // values in the same file.
    'xor-pack' => array('files' => 'text',
        're' => '/pack\s*\(\s*([\'"])H\*\1/i',
        'also' => '/[\)\]\w]\s*\^\s*[\$\(\w\'"]/',
    ),
    // include/require on a decoded or negated expression, or on a php://,
    // data:// or expect:// stream: require_once~urldecode(...),
    // include(base64_decode(...)), require 'php://input'. Paths built from
    // __DIR__, constants or variables are not these.
    'include-expr' => array('files' => 'text',
        're' => '/(?<![\w>:$])(?:require|include)(?:_once)?\s*+\(?\s*+(?:~|@?\s*+(?:(?:raw)?urldecode|base64_decode|str_rot13|hex2bin|gzinflate|gzuncompress|gzdecode|strrev|convert_uudecode)\s*\(|["\'](?:php|data|expect):\/\/)/i',
    ),
    // Bitwise NOT on decoded text or on a hex-escaped string: ~urldecode(...),
    // ~"\x95\x88" (names hidden from a text search).
    'tilde-decode' => array('files' => 'text',
        're' => '/~\s*+(?:(?:(?:raw)?urldecode|base64_decode|str_rot13|hex2bin|gzinflate|gzuncompress|strrev)\s*\(|"\\\\x[0-9a-f]{2})/i',
    ),
    // A php://filter chain that decodes: string.rot13, convert.base64-decode,
    // zlib.inflate (loads hidden code, e.g. from a phar:// entry).
    'filter-chain' => array('files' => 'text',
        're' => '/php:\/\/filter\/[^\s\'"]{0,300}?(?:convert\.base64-decode|string\.rot13|zlib\.inflate)/i',
    ),
    // Byte XOR of two strings (ord() ^ ord()) with base64_decode in the same
    // file: strings decoded with a key.
    'xor-decode' => array('files' => 'text',
        're' => '/(?<![\w>:$])ord\s*+\([^()]{0,200}+\)\s*+\^\s*+ord\s*+\(/i',
        'also' => '/(?<![\w>:$])base64_decode\s*\(/i',
    ),
    // A PHP file that starts like an archive or an image (ZIP, gzip, GIF,
    // PNG, JPEG): a polyglot, e.g. a ZIP read back through phar://.
    'binary-header' => array('files' => 'php', 're' => '/\A(?:PK\x03\x04|\x1f\x8b|GIF8[79]a|\x89PNG|\xff\xd8\xff)/'),
    // A line longer than 3000 characters in PHP or JS code (packed payloads).
    'long-line' => array('files' => 'php-js', 're' => '/^[^\n]{3001}/m'),
    // .htaccess that makes non-PHP files run as PHP or prepends a PHP file,
    // see htaccess_handler_line().
    'htaccess-handler' => array('files' => 'htaccess', 'fn' => 'htaccess_handler_line'),
    // .user.ini that prepends or appends a PHP file to every request.
    'user-ini' => array('files' => 'user-ini', 're' => IHADROP_RE_USER_INI . 'm'),
);

/*
 * Deep mode: patterns looked for in images, with the length of their
 * shortest match; chunks overlap by the longest of these minus one byte, so
 * a match split between two chunks is still found.
 */
$IHADROP_IMAGE_PATTERNS = array(
    // A PHP open tag.
    '/<\?php/i' => 5,
    // A short echo tag followed by code-like printable text; a bare "<?="
    // occurs by chance in compressed image data.
    '/<\?=[\t\r\n\x20-\x7e]{8}/' => 11,
);

/** Lowercase extensions of a name: "x.PHP.jpg" gives php, jpg; ".htaccess" gives htaccess. */
function name_exts($name)
{
    $parts = explode('.', strtolower($name));
    array_shift($parts);
    return $parts;
}

/** What the scan does with a file, by name: hash it (code), read it (text), stream it in deep mode (image). */
function file_kind($r, $name)
{
    global $IHADROP_PHP_EXT, $IHADROP_TEXT_EXT, $IHADROP_IMAGE_EXT;
    $exts = name_exts($name);
    $last = count($exts) > 0 ? $exts[count($exts) - 1] : '';
    $php = count(array_intersect($exts, $IHADROP_PHP_EXT)) > 0;
    $lastPhp = in_array($last, $IHADROP_PHP_EXT, true);
    $generated = preg_match('#^(?:var/cache|cache/smarty/compile|cache/smarty/cache|cache/cachefs|themes/[^/]+/cache|themes/[^/]+/assets/cache)/#', $r) === 1;
    $minJs = substr(strtolower($name), -7) === '.min.js';
    return array(
        'code' => $php || $last === 'js' || $name === '.htaccess' || $name === '.user.ini',
        'text' => $lastPhp || in_array($last, $IHADROP_TEXT_EXT, true),
        'image' => in_array($last, $IHADROP_IMAGE_EXT, true),
        'php' => $lastPhp,
        'php-js' => ($lastPhp || $last === 'js') && !$minJs && !$generated,
        'htaccess' => $name === '.htaccess',
        'user-ini' => $name === '.user.ini',
    );
}

/** Names of the content patterns that hit, as "name@line", in the order of $IHADROP_PATTERNS. */
function content_flags($kind, $content)
{
    global $IHADROP_PATTERNS;
    $flags = array();
    $error = false;
    foreach ($IHADROP_PATTERNS as $flag => $p) {
        if ($p['files'] !== 'text' && !$kind[$p['files']]) {
            continue;
        }
        if (isset($p['also'])) {
            $m = preg_match($p['also'], $content);
            if ($m !== 1) {
                $error = $error || $m === false;
                continue;
            }
        }
        if (isset($p['fn'])) {
            $line = call_user_func($p['fn'], $content);
        } else {
            $m = preg_match($p['re'], $content, $mm, PREG_OFFSET_CAPTURE);
            $line = $m === 1 ? line_at($content, $mm[0][1]) : ($m === false ? false : 0);
        }
        if ($line === false) {
            $error = true;
        } elseif ($line > 0) {
            $flags[] = $flag . '@' . $line;
        }
    }
    if ($error) {
        $flags[] = 'pattern-error';
    }
    return $flags;
}

define('IHADROP_RE_EVAL', '/(?<![\w>:$])(?:eval|assert)\s*\(/i');
define('IHADROP_RE_DECODER', '/(?<![\w>:$])(?:gzdecode|gzinflate|gzuncompress|base64_decode|str_rot13|strrev)\s*\(/i');
define('IHADROP_RE_EXEC', '/(?<![\w>:$])(?:system|shell_exec|passthru|exec|proc_open|popen)\s*\(/i');
define('IHADROP_RE_SUPERGLOBAL', '/\$_(?:REQUEST|POST|GET|COOKIE|SERVER)\b/');

/**
 * Lines (as keys) holding a match of $re, false on a PCRE error. One match
 * per line is enough, so the search continues on the next line.
 */
function match_lines($re, $content)
{
    $lines = array();
    $len = strlen($content);
    $pos = 0;
    $prev = 0;
    $line = 1;
    while ($pos < $len) {
        $m = preg_match($re, $content, $mm, PREG_OFFSET_CAPTURE, $pos);
        if ($m === false) {
            return false;
        }
        if ($m === 0) {
            break;
        }
        $off = $mm[0][1];
        if ($off > $prev) {
            $line += substr_count($content, "\n", $prev, $off - $prev);
            $prev = $off;
        }
        $lines[$line] = true;
        $nl = strpos($content, "\n", $off);
        if ($nl === false) {
            break;
        }
        $pos = $nl + 1;
    }
    return $lines;
}

/** eval-decode: first line with both an eval/assert call and a decoder call. */
function eval_decode_line($content)
{
    $evals = match_lines(IHADROP_RE_EVAL, $content);
    if ($evals === false) {
        return false;
    }
    if (count($evals) === 0) {
        return 0;
    }
    $decoders = match_lines(IHADROP_RE_DECODER, $content);
    if ($decoders === false) {
        return false;
    }
    foreach ($decoders as $line => $unused) {
        if (isset($evals[$line])) {
            return $line;
        }
    }
    return 0;
}

/** exec-input: first execution call with request input before the next ";". */
function exec_input_line($content)
{
    $len = strlen($content);
    $pos = 0;
    $semi = -1; // next ";" at or after the current call, false when none
    $sg = -1;   // next superglobal at or after the current call, false when none
    while ($pos < $len) {
        $m = preg_match(IHADROP_RE_EXEC, $content, $mm, PREG_OFFSET_CAPTURE, $pos);
        if ($m !== 1) {
            return $m === false ? false : 0;
        }
        $end = $mm[0][1] + strlen($mm[0][0]);
        if ($semi !== false && $semi < $end) {
            $semi = strpos($content, ';', $end);
        }
        if ($sg !== false && $sg < $end) {
            $s = preg_match(IHADROP_RE_SUPERGLOBAL, $content, $sm, PREG_OFFSET_CAPTURE, $end);
            if ($s === false) {
                return false;
            }
            $sg = $s === 1 ? $sm[0][1] : false;
        }
        if ($sg === false) {
            return 0;
        }
        if ($semi === false || $sg < $semi) {
            return line_at($content, $mm[0][1]);
        }
        $pos = $end;
    }
    return 0;
}

/**
 * superglobal-call: $_GET[...](...) directly, or a variable assigned from a
 * superglobal and called later on the same line. One pass over "$name ="
 * and "$name(" in order, with the names assigned on the current line.
 */
function superglobal_call_line($content)
{
    // The index is bounded (256 bytes, no nested "["), so a match attempt
    // never scans far: without JIT an unbounded one is quadratic on a long
    // line of unclosed "$_GET[".
    $direct = preg_match('/\$_(?:REQUEST|POST|GET|COOKIE|SERVER)\s*+(?:\[[^\]\[]{0,256}+\]\s*+)++\(/', $content, $dm, PREG_OFFSET_CAPTURE);
    if ($direct === false) {
        return false;
    }
    $best = $direct === 1 ? line_at($content, $dm[0][1]) : 0;
    $re = '/\$(\w+)\s*+(?:(=)\s*+@?\$_(?:REQUEST|POST|GET|COOKIE|SERVER)\b|\()/';
    $len = strlen($content);
    $pos = 0;
    $prev = 0;
    $line = 1;
    $assigned = array();
    while ($pos < $len) {
        $m = preg_match($re, $content, $mm, PREG_OFFSET_CAPTURE, $pos);
        if ($m === false) {
            return false;
        }
        if ($m === 0) {
            break;
        }
        $off = $mm[0][1];
        if ($best > 0 && $line >= $best) {
            break;
        }
        if ($off > $prev) {
            $nls = substr_count($content, "\n", $prev, $off - $prev);
            if ($nls > 0) {
                $line += $nls;
                $assigned = array();
            }
            $prev = $off;
        }
        if (isset($mm[2]) && $mm[2][1] >= 0) {
            $assigned[$mm[1][0]] = true;
        } elseif (isset($assigned[$mm[1][0]])) {
            return $best > 0 ? min($best, $line) : $line;
        }
        $pos = $off + strlen($mm[0][0]);
    }
    return $best;
}

/** 1-based number of the line holding byte $offset. */
function line_at($content, $offset)
{
    return $offset > 0 ? substr_count($content, "\n", 0, $offset) + 1 : 1;
}

/** The next line of $content from byte $pos (without "\r\n"/"\n"), null at the end. */
function next_line($content, &$pos)
{
    $len = strlen($content);
    if ($pos >= $len) {
        return null;
    }
    $nl = strpos($content, "\n", $pos);
    if ($nl === false) {
        $nl = $len;
    }
    $line = (string) substr($content, $pos, $nl - $pos);
    $pos = $nl + 1;
    return rtrim($line, "\r");
}

/** A quoted .htaccess argument without its quotes. */
function unquote($s)
{
    $s = trim($s);
    $n = strlen($s);
    if ($n >= 2 && ($s[0] === '"' || $s[0] === '\'') && $s[$n - 1] === $s[0]) {
        return (string) substr($s, 1, -1);
    }
    return $s;
}

/**
 * Whether a <Files>/<FilesMatch> block applies to PHP files only: its
 * pattern matches a PHP name and none of the usual other names.
 */
function block_is_php_only($tag, $arg)
{
    global $IHADROP_PHP_EXT;
    $arg = trim($arg);
    if ($tag === 'filesmatch') {
        $re = unquote($arg);
    } elseif ($tag === 'files' && strpos($arg, '~') === 0) {
        $re = unquote(substr($arg, 1));
    } elseif ($tag === 'files') {
        $re = '^' . str_replace(array('\*', '\?'), array('.*', '.'), preg_quote(unquote($arg))) . '$';
    } else {
        return false;
    }
    if ($re === '') {
        return false;
    }
    $re = '#' . str_replace('#', '\#', $re) . '#';
    $php = false;
    foreach ($IHADROP_PHP_EXT as $ext) {
        $m = @preg_match($re, 'x.' . $ext);
        if ($m === false) {
            return false;
        }
        $php = $php || $m === 1;
    }
    $others = array('jpg', 'jpeg', 'png', 'gif', 'ico', 'svg', 'webp', 'bmp', 'txt', 'html', 'htm', 'js', 'css',
        'json', 'xml', 'tpl', 'ini', 'log', 'zip', 'pdf', 'php.jpg', 'jpg.x');
    foreach ($others as $ext) {
        if (@preg_match($re, 'x.' . $ext) !== 0) {
            return false;
        }
    }
    return $php;
}

/**
 * Line of the first .htaccess directive that runs non-PHP files as PHP or
 * prepends/appends a PHP file, 0 when there is none:
 * - php_value/php_flag auto_prepend_file or auto_append_file, anywhere;
 * - php_flag engine on;
 * - AddHandler/AddType with a PHP handler for an extension outside the PHP
 *   list (AddHandler application/x-httpd-php .jpg); hosting lines mapping
 *   only PHP extensions do not count;
 * - SetHandler/ForceType with a PHP handler outside a <Files>/<FilesMatch>
 *   block limited to PHP files (FPM handlers inside <FilesMatch \.php$> do
 *   not count).
 */
function htaccess_handler_line($content)
{
    return htaccess_handler_lines(content_line_source($content));
}

/**
 * A line source over a string: a function returning array(line, cut) for
 * each line (cut is always false here), null at the end.
 */
function content_line_source($content)
{
    $pos = 0;
    return function () use ($content, &$pos) {
        $line = next_line($content, $pos);
        return $line === null ? null : array($line, false);
    };
}

/**
 * A line source over an open file, for files over IHADROP_TEXT_LIMIT: lines
 * are read with a bounded length, so one giant line cannot exhaust memory. A
 * longer line is cut to its first IHADROP_LINE_LIMIT bytes (cut = true) and
 * the rest of it is skipped. A read error sets $error and ends the source.
 */
function file_line_source($h, &$error)
{
    $error = false;
    return function () use ($h, &$error) {
        $line = fgets($h, IHADROP_LINE_LIMIT + 1);
        if ($line === false) {
            if (!feof($h)) {
                $error = true;
            }
            return null;
        }
        $cut = false;
        if (substr($line, -1) !== "\n" && !feof($h)) {
            $cut = true;
            while (($rest = fgets($h, IHADROP_LINE_LIMIT + 1)) !== false) {
                if (substr($rest, -1) === "\n") {
                    break;
                }
            }
            if ($rest === false && !feof($h)) {
                $error = true;
            }
        }
        return array(rtrim($line, "\r\n"), $cut);
    };
}

/** htaccess_handler_line() over a line source; a cut AddHandler/AddType/SetHandler/ForceType line with "php" counts as a hit. */
function htaccess_handler_lines($next)
{
    global $IHADROP_PHP_EXT;
    $n = 0;
    $phpOnly = array(); // one entry per open block: true for a PHP-only <Files>/<FilesMatch>
    while (($item = call_user_func($next)) !== null) {
        list($line, $cut) = $item;
        $n++;
        $t = trim($line);
        if ($t === '' || $t[0] === '#') {
            continue;
        }
        if (preg_match('/^<\//', $t) === 1) {
            array_pop($phpOnly);
            continue;
        }
        if (preg_match('/^<(\w+)(?:\s+(.*?))?\s*>$/', $t, $m) === 1) {
            $phpOnly[] = block_is_php_only(strtolower($m[1]), isset($m[2]) ? $m[2] : '');
            continue;
        }
        $w = preg_split('/\s+/', $t);
        $d = strtolower($w[0]);
        $a1 = isset($w[1]) ? strtolower($w[1]) : '';
        // The arguments past the cut are unknown; no honest handler line is that long.
        if ($cut && in_array($d, array('addhandler', 'addtype', 'sethandler', 'forcetype'), true) && stripos($t, 'php') !== false) {
            return $n;
        }
        if (in_array($d, array('php_value', 'php_flag', 'php_admin_value', 'php_admin_flag'), true)
            && ($a1 === 'auto_prepend_file' || $a1 === 'auto_append_file')) {
            return $n;
        }
        if ($d === 'php_flag' && $a1 === 'engine' && isset($w[2]) && in_array(strtolower($w[2]), array('on', '1', 'true'), true)) {
            return $n;
        }
        if (($d === 'addhandler' || $d === 'addtype') && strpos($a1, 'php') !== false) {
            foreach (array_slice($w, 2) as $ext) {
                if (!in_array(ltrim(strtolower(unquote($ext)), '.'), $IHADROP_PHP_EXT, true)) {
                    return $n;
                }
            }
        }
        if (($d === 'sethandler' || $d === 'forcetype') && stripos($t, 'php') !== false && !in_array(true, $phpOnly, true)) {
            return $n;
        }
    }
    return 0;
}

/** The user-ini pattern over a line source: line of the first hit, 0 when none, false on a PCRE error. */
function user_ini_lines($next)
{
    $n = 0;
    while (($item = call_user_func($next)) !== null) {
        $n++;
        $m = preg_match(IHADROP_RE_USER_INI, $item[0]);
        if ($m !== 0) {
            return $m === 1 ? $n : false;
        }
    }
    return 0;
}

/**
 * Flags of a .htaccess or .user.ini over IHADROP_TEXT_LIMIT: Apache and PHP
 * read these whatever their size, so the handler and user-ini rules still
 * run, line by line. False when the file cannot be read.
 */
function big_config_flags($full, $kind)
{
    $h = @fopen($full, 'rb');
    if ($h === false) {
        return false;
    }
    $error = false;
    $next = file_line_source($h, $error);
    if ($kind['htaccess']) {
        $flag = 'htaccess-handler';
        $line = htaccess_handler_lines($next);
    } else {
        $flag = 'user-ini';
        $line = user_ini_lines($next);
    }
    fclose($h);
    if ($error) {
        return false;
    }
    if ($line === false) {
        return array('pattern-error');
    }
    return $line > 0 ? array($flag . '@' . $line) : array();
}

/**
 * The standard PrestaShop index.php that every directory has: besides
 * comments only header() calls for Expires, Last-Modified, Cache-Control,
 * Pragma and a Location to a parent directory, and exit. Checked on PHP
 * tokens, so nothing hides inside a string or a comment.
 */
function is_std_index($content)
{
    if (!function_exists('token_get_all')) {
        return false;
    }
    $code = '';
    foreach (@token_get_all($content) as $t) {
        if (is_array($t)) {
            if (in_array($t[0], array(T_OPEN_TAG, T_CLOSE_TAG, T_COMMENT, T_DOC_COMMENT, T_WHITESPACE), true)) {
                continue;
            }
            $code .= $t[1];
        } else {
            $code .= $t;
        }
    }
    $str = '(?:\'[^\'\\\\]*\'|"[^"\\\\$]*")';
    $names = '(?:Expires|Last-Modified|Cache-Control|Pragma):';
    $hdr = 'header\((?:\'' . $names . '[^\'\\\\]*\'|"' . $names . '[^"\\\\$]*")(?:\.gmdate\(' . $str . '(?:,' . $str . ')?\)\.' . $str . ')?(?:,(?:true|false))?\);';
    $loc = 'header\((?:\'Location:\s?(?:\.\.\/)+\'|"Location:\s?(?:\.\.\/)+")\);';
    $exit = '(?:exit|die)(?:\(\))?;';
    return preg_match('/' . $loc . '/i', $code) === 1
        && preg_match('/^(?:' . $hdr . '|' . $loc . '|' . $exit . ')+$/i', $code) === 1;
}

/**
 * A blocking .htaccess: nothing but comments, blank lines, <IfModule>,
 * <Files>, <FilesMatch> wrappers and deny-only directives (Order, Deny from
 * all, Allow from none, Require all denied, php_flag engine off), with at
 * least one that blocks. Any other directive means not standard.
 */
function is_std_htaccess_deny($content)
{
    $pos = 0;
    $blocking = false;
    while (($line = next_line($content, $pos)) !== null) {
        $t = trim($line);
        if ($t === '' || $t[0] === '#') {
            continue;
        }
        if (preg_match('/^<\/?(?:IfModule|Files|FilesMatch)\b[^>]*>$/i', $t) === 1) {
            continue;
        }
        if (preg_match('/^(?:deny\s+from\s+all|require\s+all\s+denied|php_flag\s+engine\s+(?:off|0|false))$/i', $t) === 1) {
            $blocking = true;
            continue;
        }
        if (preg_match('/^(?:order\s+(?:deny\s*,\s*allow|allow\s*,\s*deny)|allow\s+from\s+none)$/i', $t) === 1) {
            continue;
        }
        return false;
    }
    return $blocking;
}

/**
 * Deep mode: the line of the first $IHADROP_IMAGE_PATTERNS match in a file
 * read in chunks, 0 when there is none, -1 on a PCRE error, false when the
 * file cannot be read.
 */
function php_in_image($path)
{
    global $IHADROP_IMAGE_PATTERNS;
    $overlap = max($IHADROP_IMAGE_PATTERNS) - 1;
    $h = @fopen($path, 'rb');
    if ($h === false) {
        return false;
    }
    $buf = '';
    $lines = 0; // newlines before $buf
    while (!feof($h)) {
        $chunk = fread($h, IHADROP_SCAN_CHUNK);
        if ($chunk === false) {
            fclose($h);
            return false;
        }
        $buf .= $chunk;
        $at = -1;
        foreach ($IHADROP_IMAGE_PATTERNS as $re => $len) {
            $m = preg_match($re, $buf, $mm, PREG_OFFSET_CAPTURE);
            if ($m === false) {
                fclose($h);
                return -1;
            }
            if ($m === 1 && ($at < 0 || $mm[0][1] < $at)) {
                $at = $mm[0][1];
            }
        }
        if ($at >= 0) {
            fclose($h);
            return $lines + line_at($buf, $at);
        }
        $keep = min($overlap, strlen($buf));
        $cut = strlen($buf) - $keep;
        $lines += $cut > 0 ? substr_count($buf, "\n", 0, $cut) : 0;
        $buf = (string) substr($buf, $cut);
    }
    fclose($h);
    return 0;
}

/**
 * Scan data of one file: array(hash or '-', flags), false when it cannot be
 * read. $raw is the blob hash when the manifest already computed it.
 */
function scan_file($full, $r, $name, $size, $algo, $raw, $deep)
{
    $kind = file_kind($r, $name);
    $content = null;
    $flags = array();
    if ($kind['text'] && $size <= IHADROP_TEXT_LIMIT) {
        $content = @file_get_contents($full);
        if ($content === false) {
            return false;
        }
    }
    $hash = '-';
    if ($kind['code']) {
        if ($raw === null) {
            if ($content !== null && strlen($content) === $size) {
                $raw = hash($algo, 'blob ' . $size . "\0" . $content);
            } else {
                $raw = hash_file_raw($algo, $full, $size);
            }
            if ($raw === false) {
                return false;
            }
        }
        $hash = $raw;
    }
    if ($content !== null) {
        $flags = content_flags($kind, $content);
        if ($name === 'index.php' && strlen($content) <= IHADROP_STD_INDEX_LIMIT && is_std_index($content)) {
            $flags[] = 'std-index';
        }
        if ($kind['htaccess'] && is_std_htaccess_deny($content)) {
            $flags[] = 'std-htaccess-deny';
        }
    } elseif ($kind['text']) {
        if ($kind['htaccess'] || $kind['user-ini']) {
            $flags = big_config_flags($full, $kind);
            if ($flags === false) {
                return false;
            }
        }
        $flags[] = 'not-read-size';
    }
    if ($deep && $kind['image']) {
        $line = php_in_image($full);
        if ($line === false) {
            return false;
        }
        if ($line > 0) {
            $flags[] = 'php-in-image@' . $line;
        } elseif ($line < 0 && !in_array('pattern-error', $flags, true)) {
            $flags[] = 'pattern-error';
        }
    }
    // Any file with a content-rule hit also gets its blob hash, so the local
    // side can skip it when it is tracked and identical to git.
    if ($hash === '-') {
        $hit = false;
        foreach ($flags as $f) {
            if (!in_array($f, array('not-read-size', 'pattern-error', 'std-index', 'std-htaccess-deny'), true)) {
                $hit = true;
            }
        }
        if ($hit) {
            if ($content !== null && strlen($content) === $size) {
                $hash = hash($algo, 'blob ' . $size . "\0" . $content);
            } else {
                $h = hash_file_raw($algo, $full, $size);
                if ($h !== false) {
                    $hash = $h;
                }
            }
        }
    }
    return array($hash, $flags);
}

// --skip=<a/b*/c>: anchored pattern, matched segment by segment against the
// path from the root; a match skips the entry and everything below it.
// --skip-name=<*.log>: matched against the name of every entry.
// --scan adds S records (see above); --deep also reads images; --no-manifest
// leaves out the F records and their hashing.
$opts = array('root' => null, 'algo' => 'sha1', 'skip' => array(), 'skipName' => array(),
    'scan' => false, 'deep' => false, 'noManifest' => false);
foreach (array_slice($argv, 1) as $arg) {
    if ($arg === '--scan') {
        $opts['scan'] = true;
    } elseif ($arg === '--deep') {
        $opts['deep'] = true;
    } elseif ($arg === '--no-manifest') {
        $opts['noManifest'] = true;
    } elseif (strpos($arg, '--root=') === 0) {
        $opts['root'] = substr($arg, 7);
    } elseif (strpos($arg, '--algo=') === 0) {
        $opts['algo'] = substr($arg, 7);
    } elseif (strpos($arg, '--skip=') === 0) {
        $segs = array();
        foreach (explode('/', substr($arg, 7)) as $seg) {
            if ($seg !== '') {
                $segs[] = segment_regex($seg);
            }
        }
        if (count($segs) > 0) {
            $opts['skip'][] = $segs;
        }
    } elseif (strpos($arg, '--skip-name=') === 0) {
        $name = substr($arg, 12);
        if ($name !== '' && strpos($name, '/') === false) {
            $opts['skipName'][] = segment_regex($name);
        }
    }
}

function skipped($r, $name, $skip, $skipName)
{
    foreach ($skipName as $re) {
        if (segment_match($re, $name)) {
            return true;
        }
    }
    if (count($skip) === 0) {
        return false;
    }
    $parts = explode('/', $r);
    foreach ($skip as $segs) {
        if (count($segs) !== count($parts)) {
            continue;
        }
        $all = true;
        foreach ($segs as $i => $re) {
            if (!segment_match($re, $parts[$i])) {
                $all = false;
                break;
            }
        }
        if ($all) {
            return true;
        }
    }
    return false;
}

if ($opts['algo'] !== 'sha1' && $opts['algo'] !== 'sha256') {
    fail_args('invalid --algo');
}
if ($opts['root'] === null || $opts['root'] === '' || !is_dir($opts['root'])) {
    fail_args('missing or invalid --root');
}
if (($opts['deep'] || $opts['noManifest']) && !$opts['scan']) {
    fail_args('--deep and --no-manifest need --scan');
}

$count = 0;

/** An S record; size, mtime and hash '-' when unknown. */
function out_scan($r, $size, $mtime, $hash, $flags, &$count)
{
    out("S\0" . $r . "\0" . $size . "\0" . $mtime . "\0" . $hash . "\0" . implode(',', $flags) . "\0");
    $count++;
}

/*
 * Walks one directory. $skippedDir: the directory is under a --skip entry or
 * a nested .git (only walked in scan mode). F, L and E records are written
 * only for entries that belong to the manifest, so the manifest of an audit
 * with --scan is the same as without it. In scan mode every entry also gets
 * an S record: symlinks flagged "link", entries that cannot be stat'ed or
 * read flagged "not-read" (size and mtime '-' for those without a stat and
 * for unreadable directories).
 */
function scan($root, $rel, $o, $skippedDir, &$count)
{
    $dir = $rel === '' ? $root : $root . '/' . $rel;
    $h = @opendir($dir);
    if ($h === false) {
        // The root keeps the plain audit's E record in every mode.
        if ($rel === '' || (!$skippedDir && !$o['noManifest'])) {
            out("E\0" . $rel . "\0cannot read directory\0");
            $count++;
        }
        if ($o['scan'] && $rel !== '') {
            out_scan($rel, '-', '-', '-', array('not-read'), $count);
        }
        return;
    }
    $names = array();
    while (($name = readdir($h)) !== false) {
        if ($name !== '.' && $name !== '..') {
            $names[] = $name;
        }
    }
    closedir($h);
    sort($names, SORT_STRING);
    foreach ($names as $name) {
        $r = $rel === '' ? $name : $rel . '/' . $name;
        $full = $root . '/' . $r;
        $skip = $skippedDir || skipped($r, $name, $o['skip'], $o['skipName']);
        if ($skip && !$o['scan']) {
            continue;
        }
        $manifest = !$skip && !$o['noManifest'];
        $algo = $o['algo'];
        $st = @lstat($full);
        if ($st === false) {
            if ($manifest) {
                out("E\0" . $r . "\0cannot stat\0");
                $count++;
            }
            if ($o['scan']) {
                out_scan($r, '-', '-', '-', array('not-read'), $count);
            }
            continue;
        }
        $mode = $st['mode'] & 0170000;
        if ($mode === 0120000) {
            if ($manifest) {
                out("L\0" . $r . "\0");
                $count++;
            }
            if ($o['scan']) {
                out_scan($r, $st['size'], $st['mtime'], '-', array('link'), $count);
            }
        } elseif ($mode === 0040000) {
            // The audit never enters .git; the scan only skips the root one.
            if ($name === '.git' && (!$o['scan'] || $rel === '')) {
                continue;
            }
            scan($root, $r, $o, $skip || $name === '.git', $count);
        } elseif ($mode === 0100000) {
            $size = $st['size'];
            $raw = null;
            $readable = $manifest ? manifest_file($full, $r, $algo, $size, $raw, $count) : true;
            if ($o['scan']) {
                $res = $readable ? scan_file($full, $r, $name, $size, $algo, $raw, $o['deep']) : false;
                if ($res === false) {
                    $res = array('-', array('not-read'));
                }
                out_scan($r, $size, $st['mtime'], $res[0], $res[1], $count);
            }
        }
    }
}

/**
 * Writes the F record of a file (or E when it cannot be read) and sets $raw.
 * Returns false when the file could not be read.
 */
function manifest_file($full, $r, $algo, $size, &$raw, &$count)
{
    $raw = hash_file_raw($algo, $full, $size);
    $crlf = $raw === false ? false : count_crlf($full);
    $norm = false;
    if ($crlf === 0) {
        $norm = $raw;
    } elseif ($crlf !== false) {
        $norm = hash_file_norm($algo, $full, $size - $crlf);
    }
    if ($norm === false) {
        $raw = null;
        out("E\0" . $r . "\0cannot read file\0");
        $count++;
        return false;
    }
    out("F\0" . $r . "\0" . $raw . "\0" . $norm . "\0" . $size . "\0");
    $count++;
    return true;
}

scan(rtrim($opts['root'], '/'), '', $opts, false, $count);
out("END\0" . $count . "\0");
exit(0);
