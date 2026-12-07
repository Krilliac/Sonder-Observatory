//! Command-line launch contract.
//!
//! Standalone use and the Sonder Flutter launch flow (docs/INTEGRATION.md)
//! pass these arguments:
//!
//! ```text
//! sonder-observatory [--connect <url> [--token-file <path>]]... [--session <id>]
//!                    [--capability-file <path> | --capability <token>]
//!                    [--open <recording>]
//! ```
//!
//! - `--connect` (alias `--endpoint`) is repeatable. Each URL is `ws`, `wss`,
//!   `http` or `https`; plain `ws`/`http` only to a loopback host. URLs with
//!   credentials or a `token`/`access_token`/`api_key` parameter (a query
//!   parameter, or a `;` matrix parameter of a path segment) are refused.
//!   `connect` keeps the first accepted URL; `connectAll` lists all of them.
//! - `--token-file` is an alias of `--capability-file`: the file is read
//!   once (at most 4 KiB, trimmed) and the token is kept in memory only and
//!   never logged. A token file given right after a `--connect` binds to that
//!   URL (`connectTokens[i]`), so each producer only ever receives its own
//!   token. A token file not bound to a URL is the `capability`: only the
//!   last unbound token is kept (earlier ones are dropped with a warning,
//!   and an argv `--capability` after the file replaces it). It is applied
//!   only when exactly one `--connect` was given, that URL is http(s) and
//!   was accepted, it has no token file of its own, and no `--connect` was
//!   empty or rejected; never to ws(s) URLs (browsers cannot send it
//!   there). Tokens are printable ASCII without spaces (the frontend's rule).
//! - `--capability <token>` (argv) is kept for older frontends as
//!   `capability` only. Tokens never come from argv (other local users can
//!   read a process's command line), so it is never used as a bearer token
//!   for a `--connect` URL; use `--token-file`.
//!
//! Both `--flag value` and `--flag=value` forms work. Invalid values are
//! dropped with a warning rather than aborting startup so the viewer can still
//! open and explain the problem.

use serde::Serialize;
use std::io::Read;
use std::path::PathBuf;
use tauri::Url;

/// Upper bound for a capability token read from a file or argument.
const MAX_CAPABILITY_BYTES: usize = 4096;

/// Query or path matrix parameters that would carry a secret in a URL.
const SECRET_QUERY_PARAMS: [&str; 3] = ["token", "access_token", "api_key"];

/// One `--connect` argument and the token given right after it, if any.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RawConnect {
    pub url: String,
    pub token: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RawLaunchArgs {
    pub connect: Vec<RawConnect>,
    /// Number of `--connect` / `--endpoint` flags encountered with a missing or empty value.
    pub dropped_connect_flags: usize,
    pub session: Option<String>,
    /// Token not bound to a `--connect` URL.
    pub capability: Option<String>,
    /// `capability` came from argv (`--capability`), not from a file.
    pub capability_from_argv: bool,
    pub open: Option<PathBuf>,
    pub warnings: Vec<String>,
}

/// Validated launch arguments handed to the frontend (the `open` recording is
/// resolved into a read grant separately, see `recording.rs`).
#[derive(Debug, Default, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LaunchArgs {
    /// First accepted `--connect` URL (kept for older frontends).
    pub connect: Option<String>,
    /// Every accepted `--connect` URL, in argument order.
    pub connect_all: Vec<String>,
    /// Bearer token per `connect_all` entry (same length), or null.
    pub connect_tokens: Vec<Option<String>>,
    pub session: Option<String>,
    pub capability: Option<String>,
    pub warnings: Vec<String>,
}

/// Reads a token file: at most 4 KiB, UTF-8, trimmed. Errors never include
/// the file contents.
fn read_token_file(path: &str) -> Result<String, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("cannot read token file: {e}"))?;
    read_token(file)
}

/// Reads at most one byte past the limit, so an endless source (`/dev/zero`,
/// a huge file) cannot exhaust memory or stall startup before the check.
fn read_token(reader: impl Read) -> Result<String, String> {
    let mut bytes = Vec::with_capacity(MAX_CAPABILITY_BYTES + 1);
    reader
        .take(MAX_CAPABILITY_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("cannot read token file: {e}"))?;
    if bytes.len() > MAX_CAPABILITY_BYTES {
        return Err("token file is too large (max 4 KiB)".into());
    }
    let text = String::from_utf8(bytes).map_err(|_| "token file is not UTF-8".to_string())?;
    Ok(text.trim().to_string())
}

/// Parse `args` (excluding argv[0]).
pub fn parse<I, S>(args: I) -> RawLaunchArgs
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let mut out = RawLaunchArgs::default();
    let mut it = args.into_iter().map(Into::into).peekable();
    // Index of the --connect a directly following token may bind to.
    let mut bindable: Option<usize> = None;
    while let Some(arg) = it.next() {
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f.to_string(), Some(v.to_string())),
            _ => (arg.clone(), None),
        };
        let known = matches!(
            flag.as_str(),
            "--connect"
                | "--endpoint"
                | "--session"
                | "--capability"
                | "--capability-file"
                | "--token-file"
                | "--open"
        );
        if !known {
            // Any intervening flag or positional argument breaks adjacency to the
            // preceding `--connect`, so a later `--token-file` cannot misbind to it.
            bindable = None;
            // Tauri dev / OS launchers may inject their own args; ignore quietly
            // unless it looks like one of ours.
            if flag.starts_with("--") {
                out.warnings.push(format!("ignored unknown argument {flag}"));
            }
            continue;
        }
        let value = match inline {
            Some(v) => Some(v),
            None => match it.peek() {
                Some(next) if !next.starts_with("--") => it.next(),
                _ => None,
            },
        };
        let Some(value) = value.filter(|v| !v.is_empty()) else {
            bindable = None;
            if matches!(flag.as_str(), "--connect" | "--endpoint") {
                out.dropped_connect_flags += 1;
            }
            out.warnings.push(format!("{flag} requires a value"));
            continue;
        };
        let token = match flag.as_str() {
            "--connect" | "--endpoint" => {
                out.connect.push(RawConnect { url: value, token: None });
                bindable = Some(out.connect.len() - 1);
                continue;
            }
            "--session" => {
                out.session = Some(value);
                bindable = None;
                continue;
            }
            "--open" => {
                out.open = Some(PathBuf::from(value));
                bindable = None;
                continue;
            }
            "--capability" => {
                out.warnings.push(
                    "--capability exposes the token to other local processes and is not used to authenticate \
                     --connect URLs; use --token-file"
                        .into(),
                );
                if out.capability.is_some() {
                    out.warnings.push(
                        "--capability: more than one token without a preceding --connect; the last one is used".into(),
                    );
                }
                out.capability = Some(value);
                out.capability_from_argv = true;
                bindable = None;
                continue;
            }
            "--capability-file" | "--token-file" => match read_token_file(&value) {
                Ok(token) => token,
                Err(e) => {
                    out.warnings.push(format!("{flag}: {e}"));
                    bindable = None;
                    continue;
                }
            },
            _ => unreachable!(),
        };
        match bindable.take() {
            Some(i) => out.connect[i].token = Some(token),
            None => {
                if out.capability.is_some() {
                    out.warnings.push(format!(
                        "{flag}: more than one token without a preceding --connect; the last one is used"
                    ));
                }
                out.capability = Some(token);
                out.capability_from_argv = false;
            }
        }
    }
    out
}

/// A usable bearer token: 1 to 4096 bytes of printable ASCII without spaces
/// (0x21..=0x7e), the same rule `LiveConnectionManager` applies.
fn valid_token(token: &str) -> bool {
    !token.is_empty() && token.len() <= MAX_CAPABILITY_BYTES && token.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

/// Validate the raw arguments into what the frontend may see.
pub fn validate(raw: &RawLaunchArgs) -> LaunchArgs {
    let mut warnings = raw.warnings.clone();
    let mut connect_all = Vec::new();
    let mut connect_tokens = Vec::new();
    let mut rejected_connects = raw.dropped_connect_flags;
    for (i, entry) in raw.connect.iter().enumerate() {
        let url = match validate_connect_url(&entry.url) {
            Ok(url) => url,
            Err(e) => {
                rejected_connects += 1;
                warnings.push(format!("--connect #{} rejected: {e}", i + 1));
                continue;
            }
        };
        let token = entry.token.as_deref().and_then(|t| {
            if !valid_token(t) {
                warnings.push(format!(
                    "token for --connect #{} rejected: empty, too long, or not printable ASCII without spaces",
                    i + 1
                ));
                return None;
            }
            if is_ws(&url) {
                warnings.push(format!(
                    "token for --connect #{} not applied: a bearer token cannot be sent over WebSocket",
                    i + 1
                ));
                return None;
            }
            Some(t.to_string())
        });
        connect_all.push(url);
        connect_tokens.push(token);
    }
    let session = raw.session.as_deref().and_then(|s| {
        let ok = !s.is_empty()
            && s.len() <= 128
            && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'));
        if !ok {
            warnings.push("--session rejected: expected 1-128 chars of [A-Za-z0-9_.:-]".into());
        }
        ok.then(|| s.to_string())
    });
    let capability = raw.capability.as_deref().and_then(|c| {
        let ok = valid_token(c);
        if !ok {
            warnings.push("capability rejected: empty, too long, or not printable ASCII without spaces".into());
        }
        ok.then(|| c.to_string())
    });
    // Only a file-sourced capability may authenticate a connection, and only when
    // a single `--connect`/`--endpoint` was given, passed validation as http(s),
    // and did not already have a bound token.
    if let Some(token) = capability.as_deref().filter(|_| !raw.capability_from_argv) {
        if !connect_all.is_empty() {
            let http: Vec<usize> = (0..connect_all.len()).filter(|&i| !is_ws(&connect_all[i])).collect();
            if rejected_connects > 0 {
                warnings.push(
                    "a token without a preceding --connect is not applied when another --connect argument was \
                     empty or rejected; put --token-file right after the --connect it belongs to"
                        .into(),
                );
            } else if raw.connect.len() == 1 {
                if http.as_slice() == [0] && raw.connect[0].token.is_none() && connect_tokens[0].is_none() {
                    connect_tokens[0] = Some(token.to_string());
                }
            } else if http.len() > 1 {
                warnings.push(
                    "a token without a preceding --connect is not applied when several http(s) URLs are given; \
                     put --token-file right after the --connect it belongs to"
                        .into(),
                );
            } else if !http.is_empty() {
                warnings.push(
                    "a token without a preceding --connect is not applied when multiple --connect URLs are given; \
                     put --token-file right after the --connect it belongs to"
                        .into(),
                );
            }
        }
    }
    LaunchArgs {
        connect: connect_all.first().cloned(),
        connect_all,
        connect_tokens,
        session,
        capability,
        warnings,
    }
}

fn is_ws(url: &str) -> bool {
    url.starts_with("ws://") || url.starts_with("wss://")
}

fn is_loopback(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost"
    )
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_param_key(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.replace('+', " "))
}

fn is_secret_param_key(raw_key: &str) -> bool {
    let decoded = decode_param_key(raw_key);
    let lower = decoded.trim().to_ascii_lowercase();
    SECRET_QUERY_PARAMS.contains(&lower.as_str())
}

fn has_secret_url_param(url: &Url) -> bool {
    if url
        .query_pairs()
        .any(|(k, _)| SECRET_QUERY_PARAMS.contains(&k.trim().to_ascii_lowercase().as_str()))
    {
        return true;
    }
    if let Some(query) = url.query() {
        for part in query.split(['&', ';']) {
            let key = part.split_once('=').map_or(part, |(k, _)| k);
            if is_secret_param_key(key) {
                return true;
            }
        }
    }
    for segment in url.path().split('/') {
        if let Some((_, matrix)) = segment.split_once(';') {
            for part in matrix.split(';') {
                let key = part.split_once('=').map_or(part, |(k, _)| k);
                if is_secret_param_key(key) {
                    return true;
                }
            }
        }
    }
    false
}

/// Live telemetry URL policy (docs/SECURITY_PRIVACY.md): `wss`/`https` to any
/// host, plain `ws`/`http` only to CSP-permitted loopback hosts (`127.0.0.1`
/// or `localhost`; CSP host sources cannot express IPv6 literals, so `[::1]` is refused). Credentials and token query parameters in the URL
/// are refused.
pub fn validate_connect_url(input: &str) -> Result<String, String> {
    let url = Url::parse(input).map_err(|e| format!("invalid URL ({e})"))?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("credentials in URL are not allowed".into());
    }
    if has_secret_url_param(&url) {
        return Err("token query parameters are not allowed; use --token-file".into());
    }
    let host = url.host_str().ok_or("URL has no host")?;
    match url.scheme() {
        "wss" | "https" => {}
        scheme @ ("ws" | "http") => {
            if host == "[::1]" {
                return Err(format!(
                    "plain {scheme}:// to [::1] is not supported: the webview CSP cannot allow IPv6 literals; use 127.0.0.1 or localhost"
                ));
            }
            if !is_loopback(host) {
                let secure = if scheme == "ws" { "wss" } else { "https" };
                return Err(format!(
                    "plain {scheme}:// is only allowed to a loopback host (127.0.0.1 or localhost); use {secure}:// for {host}"
                ));
            }
        }
        other => return Err(format!("unsupported scheme {other}:// (expected ws, wss, http or https)")),
    }
    Ok(url.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn token_file(dir: &std::path::Path, name: &str, contents: &[u8]) -> String {
        let path = dir.join(name);
        std::fs::File::create(&path).unwrap().write_all(contents).unwrap();
        path.to_string_lossy().into_owned()
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sonder-obs-launch-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parses_both_forms_and_alias() {
        let raw = parse(["--endpoint", "ws://127.0.0.1:49152/telemetry", "--open=rec/manifest.json", "--session", "ses_1"]);
        assert_eq!(raw.connect, vec![RawConnect { url: "ws://127.0.0.1:49152/telemetry".into(), token: None }]);
        assert_eq!(raw.open, Some(PathBuf::from("rec/manifest.json")));
        assert_eq!(raw.session.as_deref(), Some("ses_1"));
        assert!(raw.warnings.is_empty());
    }

    #[test]
    fn missing_value_and_unknown_flags_warn() {
        let raw = parse(["--connect", "--open", "x", "--bogus", "positional"]);
        assert!(raw.connect.is_empty());
        assert_eq!(raw.open, Some(PathBuf::from("x")));
        assert_eq!(raw.warnings.len(), 2);
    }

    #[test]
    fn connect_is_repeatable_and_keeps_the_first() {
        let raw = parse([
            "--connect",
            "http://127.0.0.1:11435",
            "--endpoint=http://127.0.0.1:11437",
            "--connect",
            "ws://127.0.0.1:8765",
        ]);
        let v = validate(&raw);
        assert_eq!(v.connect.as_deref(), Some("http://127.0.0.1:11435/"));
        assert_eq!(
            v.connect_all,
            vec!["http://127.0.0.1:11435/", "http://127.0.0.1:11437/", "ws://127.0.0.1:8765/"]
        );
        assert_eq!(v.connect_tokens, vec![None, None, None]);
        assert!(v.warnings.is_empty(), "{:?}", v.warnings);
    }

    #[test]
    fn url_policy() {
        for ok in [
            "ws://127.0.0.1:1/t",
            "ws://localhost:1/t",
            "http://127.0.0.1:11435",
            "http://localhost:11437/.well-known/sonder-telemetry",
            "wss://node.example:443/t",
            "https://node.example/v1/observability/events?format=ndjson",
        ] {
            assert!(validate_connect_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "ws://[::1]:1/t",
            "http://[::1]:11435/sse",
            "http://127.0.0.2:1/sse",
            "http://127.1.2.3:1/sse",
            "ws://127.1.2.3:1/t",
            "ws://192.168.1.2:1/t",
            "http://10.0.0.1:11435",
            "http://node.example/",
            "ftp://127.0.0.1/",
            "wss://u:p@node.example/",
            "https://user@node.example/",
            "http://127.0.0.1:11435/?token=abc",
            "https://node.example/sse?Access_Token=abc",
            "not a url",
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "http://127.0.0.1.evil.com:11435",
            "http://localhost.evil.com:11435",
            "ws://127.0.0.1.evil.com:1/t",
            "ws://localhost.evil.com:1/t",
        ] {
            assert!(validate_connect_url(bad).is_err(), "{bad}");
        }
        let err = validate_connect_url("http://127.1.2.3:1/sse").unwrap_err();
        assert!(err.contains("127.0.0.1"), "{err}");
        assert!(err.contains("localhost"), "{err}");
        let v6 = validate_connect_url("http://[::1]:11435/sse").unwrap_err();
        assert!(v6.contains("[::1] is not supported") && v6.contains("IPv6 literals") && v6.contains("127.0.0.1"), "{v6}");
    }

    #[test]
    fn validate_drops_bad_values() {
        let raw = parse([
            "--connect",
            "ws://10.0.0.1/",
            "--connect",
            "http://127.0.0.1:1/?access_token=abc",
            "--session",
            "bad id!",
        ]);
        let v = validate(&raw);
        assert_eq!(v.connect, None);
        assert!(v.connect_all.is_empty());
        assert!(v.connect_tokens.is_empty());
        assert_eq!(v.session, None);
        assert_eq!(v.warnings.len(), 3);
        // The rejected URL (and the secret in it) is not echoed.
        assert!(v.warnings.iter().all(|w| !w.contains("abc")), "{:?}", v.warnings);
    }

    #[test]
    fn token_file_binds_to_the_preceding_connect() {
        let dir = temp_dir("bind");
        let rt = token_file(&dir, "rt", b"runtime-key\n");
        let inf = token_file(&dir, "inf", b"  inference-key  ");
        let raw = parse([
            "--connect",
            "http://127.0.0.1:11435",
            "--token-file",
            &rt,
            "--connect",
            "http://127.0.0.1:11437",
            &format!("--capability-file={inf}"),
            "--connect",
            "http://127.0.0.1:8766/sse",
        ]);
        let v = validate(&raw);
        assert_eq!(
            v.connect_tokens,
            vec![Some("runtime-key".to_string()), Some("inference-key".to_string()), None]
        );
        assert_eq!(v.capability, None);
        assert!(v.warnings.is_empty(), "{:?}", v.warnings);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn unbound_token_applies_only_to_a_single_http_url() {
        let dir = temp_dir("unbound");
        let tok = token_file(&dir, "tok", b"shared");
        // Legacy order: token before any --connect.
        let single = validate(&parse(["--token-file", &tok, "--connect", "http://127.0.0.1:11435"]));
        assert_eq!(single.capability.as_deref(), Some("shared"));
        assert_eq!(single.connect_tokens, vec![Some("shared".to_string())]);

        let several = validate(&parse([
            "--token-file",
            &tok,
            "--connect",
            "http://127.0.0.1:11435",
            "--connect",
            "http://127.0.0.1:11437",
        ]));
        assert_eq!(several.connect_tokens, vec![None, None]);
        assert!(several.warnings.iter().any(|w| w.contains("several http(s) URLs")));
        assert!(several.warnings.iter().all(|w| !w.contains("shared")));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn tokens_never_go_to_websocket_urls() {
        let dir = temp_dir("ws");
        let tok = token_file(&dir, "tok", b"secret");
        let bound = validate(&parse(["--connect", "ws://127.0.0.1:8765", "--token-file", &tok]));
        assert_eq!(bound.connect_all, vec!["ws://127.0.0.1:8765/"]);
        assert_eq!(bound.connect_tokens, vec![None]);
        assert!(bound.warnings.iter().any(|w| w.contains("WebSocket")));
        let unbound = validate(&parse(["--token-file", &tok, "--connect", "ws://127.0.0.1:8765"]));
        assert_eq!(unbound.connect_tokens, vec![None]);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn argv_capability_is_never_a_bearer_token() {
        let v = validate(&parse(["--connect", "http://127.0.0.1:1", "--capability", "X"]));
        assert_eq!(v.connect_tokens, vec![None]);
        assert_eq!(v.capability.as_deref(), Some("X"));
        assert!(v.warnings.iter().any(|w| w.contains("use --token-file")));
        let before = validate(&parse(["--capability=X", "--connect", "http://127.0.0.1:1"]));
        assert_eq!(before.connect_tokens, vec![None]);

        // A token file still binds or applies as before; a later argv
        // capability replaces the unbound one and is then not applied.
        let dir = temp_dir("argv");
        let tok = token_file(&dir, "tok", b"from-file");
        let file_then_argv = validate(&parse(["--token-file", &tok, "--capability", "X", "--connect", "http://127.0.0.1:1"]));
        assert_eq!(file_then_argv.connect_tokens, vec![None]);
        let argv_then_file = validate(&parse(["--capability", "X", "--token-file", &tok, "--connect", "http://127.0.0.1:1"]));
        assert_eq!(argv_then_file.connect_tokens, vec![Some("from-file".to_string())]);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn tokens_must_be_printable_ascii_without_spaces() {
        let dir = temp_dir("ascii");
        for (name, contents) in [("space", "abc def".as_bytes()), ("unicode", "tök".as_bytes()), ("tab", b"a\tb")] {
            let file = token_file(&dir, name, contents);
            let v = validate(&parse(["--connect", "http://127.0.0.1:1", "--token-file", &file]));
            assert_eq!(v.connect_tokens, vec![None], "{name}");
            assert!(v.warnings.iter().any(|w| w.contains("not printable ASCII without spaces")), "{name}: {:?}", v.warnings);
            let unbound = validate(&parse(["--token-file", &file]));
            assert_eq!(unbound.capability, None, "{name}");
        }
        let ok = token_file(&dir, "ok", b"  A-b_c.~!9  \n");
        let v = validate(&parse(["--connect", "http://127.0.0.1:1", "--token-file", &ok]));
        assert_eq!(v.connect_tokens, vec![Some("A-b_c.~!9".to_string())]);
        std::fs::remove_dir_all(dir).ok();
    }

    /// An endless token source (like `/dev/zero` or a huge file), capped so
    /// an unbounded reader still terminates; counts what was consumed.
    struct Endless {
        consumed: usize,
    }

    impl Read for Endless {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = buf.len().min((1 << 20) - self.consumed);
            buf[..n].fill(b'a');
            self.consumed += n;
            Ok(n)
        }
    }

    #[test]
    fn token_read_is_bounded() {
        let mut source = Endless { consumed: 0 };
        let err = read_token(&mut source).unwrap_err();
        assert!(err.contains("too large"), "{err}");
        assert!(source.consumed <= MAX_CAPABILITY_BYTES + 1, "read {} bytes", source.consumed);
    }

    #[cfg(unix)]
    #[test]
    fn token_file_from_endless_device_is_refused() {
        let raw = parse(["--token-file", "/dev/zero"]);
        assert_eq!(raw.capability, None);
        assert!(raw.warnings.iter().any(|w| w.contains("too large")), "{:?}", raw.warnings);
    }

    #[test]
    fn token_file_limits() {
        let dir = temp_dir("limits");
        let big = token_file(&dir, "big", &vec![b'a'; MAX_CAPABILITY_BYTES + 1]);
        let raw = parse(["--connect", "http://127.0.0.1:1", "--token-file", &big]);
        assert_eq!(raw.connect[0].token, None);
        assert!(raw.warnings.iter().any(|w| w.contains("too large")));
        let missing = parse(["--token-file", "/nonexistent/sonder-token"]);
        assert_eq!(missing.capability, None);
        assert!(missing.warnings[0].starts_with("--token-file: cannot read token file"));
        let empty = token_file(&dir, "empty", b"  \n");
        let v = validate(&parse(["--connect", "http://127.0.0.1:1", "--token-file", &empty]));
        assert_eq!(v.connect_tokens, vec![None]);
        assert!(v.warnings.iter().any(|w| w.contains("token for --connect #1 rejected")));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn empty_or_intervening_flags_do_not_misbind_token_file() {
        let dir = temp_dir("m09-02-stale-bindable");
        let tok_b = token_file(&dir, "b.tok", b"secret-producer-b");

        for (label, args) in [
            (
                "empty connect value",
                vec!["--connect", "https://producer-a.example", "--connect", "", "--token-file", &tok_b],
            ),
            (
                "empty inline connect",
                vec!["--connect", "https://producer-a.example", "--connect=", "--token-file", &tok_b],
            ),
            (
                "missing connect value",
                vec!["--connect", "https://producer-a.example", "--connect", "--token-file", &tok_b],
            ),
            (
                "leading empty connect before valid connect",
                vec!["--connect", "", "--token-file", &tok_b, "--connect", "https://producer-a.example"],
            ),
        ] {
            let raw = parse(args);
            assert_eq!(raw.connect[0].token, None, "{label}: raw token misbound");
            let v = validate(&raw);
            assert_eq!(v.connect_all, vec!["https://producer-a.example/"], "{label}");
            assert_eq!(v.connect_tokens, vec![None], "{label}: validated token misbound");
            assert!(v.warnings.iter().all(|w| !w.contains("secret-producer-b")), "{label}: {:?}", v.warnings);
        }

        for (label, args) in [
            (
                "empty session between connect and token",
                vec![
                    "--connect",
                    "https://producer-a.example",
                    "--session",
                    "",
                    "--token-file",
                    &tok_b,
                    "--connect",
                    "https://producer-b.example",
                ],
            ),
            (
                "unknown flag between connect and token",
                vec![
                    "--connect",
                    "https://producer-a.example",
                    "--unknown-flag",
                    "--token-file",
                    &tok_b,
                    "--connect",
                    "https://producer-b.example",
                ],
            ),
            (
                "positional arg between connect and token",
                vec![
                    "--connect",
                    "https://producer-a.example",
                    "positional",
                    "--token-file",
                    &tok_b,
                    "--connect",
                    "https://producer-b.example",
                ],
            ),
        ] {
            let raw = parse(args);
            assert_eq!(raw.connect[0].token, None, "{label}: raw token misbound to producer-a");
            let v = validate(&raw);
            assert_eq!(v.connect_tokens, vec![None, None], "{label}: validated token misbound");
            assert!(v.warnings.iter().all(|w| !w.contains("secret-producer-b")), "{label}: {:?}", v.warnings);
        }

        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn unbound_token_not_applied_when_another_connect_rejected_or_multiple_given() {
        let dir = temp_dir("m09-02-rejected-connect");
        let tok_b = token_file(&dir, "b.tok", b"secret-producer-b");
        let bad_tok = token_file(&dir, "bad.tok", b"invalid token");

        let v_rejected = validate(&parse([
            "--token-file",
            &tok_b,
            "--connect",
            "https://producer-a.example",
            "--connect",
            "http://10.0.0.2:11437",
        ]));
        assert_eq!(v_rejected.connect_all, vec!["https://producer-a.example/"]);
        assert_eq!(v_rejected.connect_tokens, vec![None]);
        assert!(v_rejected.warnings.iter().any(|w| w.contains("not applied")), "{:?}", v_rejected.warnings);
        assert!(v_rejected.warnings.iter().all(|w| !w.contains("secret-producer-b")), "{:?}", v_rejected.warnings);

        let v_mixed = validate(&parse([
            "--token-file",
            &tok_b,
            "--connect",
            "ws://127.0.0.1:8765",
            "--connect",
            "https://producer-a.example",
        ]));
        assert_eq!(v_mixed.connect_tokens, vec![None, None]);
        assert!(v_mixed.warnings.iter().any(|w| w.contains("not applied")), "{:?}", v_mixed.warnings);

        let v_bad_bound = validate(&parse([
            "--connect",
            "https://producer-a.example",
            "--token-file",
            &bad_tok,
            "--session",
            "s1",
            "--token-file",
            &tok_b,
        ]));
        assert_eq!(v_bad_bound.connect_tokens, vec![None]);

        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn url_policy_refuses_api_key_and_semicolon_secrets() {
        for bad in [
            "http://127.0.0.1:11435/?api_key=abc",
            "https://node.example/sse?format=ndjson;token=abc",
            "https://node.example/sse?format=ndjson;API_KEY=abc",
            "http://127.0.0.1:11435/;token=abc",
            "http://127.0.0.1:11435/v1/events;api_key=abc",
            "https://node.example/v1;access_token=abc/events",
            "http://127.0.0.1:11435/;%74oken=abc",
        ] {
            assert!(validate_connect_url(bad).is_err(), "expected error for {bad}");
        }
        // Non-secret matrix or query parameters remain allowed.
        assert!(validate_connect_url("http://127.0.0.1:11435/v1/events;format=ndjson").is_ok());
    }
}
