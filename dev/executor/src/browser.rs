//! CDP browser windows for executor instances (`$browser` in executor.json).
//!
//! Each window is one Chrome profile on one CDP port, run as a transient user unit
//! `executor-browser-<port>.service` so it outlives executor restarts. Executor only
//! (re)creates a unit when its launch spec changes; tabs follow the config through CDP,
//! and a resident KWin script puts each window on its monitor before its first frame.

use crate::cli::{CliError, fail};
use crate::config::{Autostart, NormalizedConfig};
use crate::paths::{home, state_dir};
use crate::proxy::local_url;
use crate::runner::fingerprint;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::Notify;

pub const RESERVED_KEY: &str = "$browser";
pub const DEFAULT_WIDTH: u32 = 1440;
pub const DEFAULT_HEIGHT: u32 = 900;
const CHROME_BIN: &str = "/usr/bin/google-chrome-stable";
const KWIN_PLUGIN: &str = "executor-browser-placement";
const UNIT_PREFIX: &str = "executor-browser-";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(5);
/// Opening a locked wallet waits for the user's password at login.
const WALLET_OPEN_TIMEOUT: Duration = Duration::from_secs(600);
const IDLE_TICK: Duration = Duration::from_secs(30);
const WAIT_GRAPHICAL_TICK: Duration = Duration::from_secs(2);

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/// Which window an instance's tab goes to.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum BrowserTarget {
    /// The window marked `default` (else the lowest port).
    #[default]
    Default,
    /// No tab.
    Off,
    Cdp(u16),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WindowSpec {
    /// Monitor by KDE priority (1 = primary). None leaves placement to KWin.
    pub screen: Option<u32>,
    /// None takes `$browser.maximize`.
    pub maximize: Option<bool>,
    pub width: u32,
    pub height: u32,
    /// Fixed tabs opened before the instance tabs.
    pub urls: Vec<String>,
    pub default: bool,
    /// `None` when the key is absent: boot leaves the window as it is.
    pub autostart: Option<Autostart>,
}

impl Default for WindowSpec {
    fn default() -> Self {
        Self {
            screen: None,
            maximize: None,
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            urls: Vec::new(),
            default: false,
            autostart: None,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BrowserSettings {
    pub maximize: bool,
    pub windows: BTreeMap<u16, WindowSpec>,
}

impl BrowserSettings {
    pub fn default_port(&self) -> Option<u16> {
        self.windows
            .iter()
            .find(|(_, w)| w.default)
            .map(|(port, _)| *port)
            .or_else(|| self.windows.keys().next().copied())
    }
}

fn parse_port(value: &Value) -> Option<u16> {
    let port = match value {
        Value::Number(n) => n.as_u64().and_then(|n| u16::try_from(n).ok()),
        Value::String(s) => s.trim().parse::<u16>().ok(),
        _ => None,
    }?;
    (port != 0).then_some(port)
}

/// `browser: false | {"cdp": <port>}`, or the older `browser-cdp: "<port>"`.
pub fn parse_target(name: &str, obj: &Map<String, Value>) -> Result<BrowserTarget, CliError> {
    match obj.get("browser") {
        None | Some(Value::Bool(true)) => {}
        Some(Value::Bool(false)) => return Ok(BrowserTarget::Off),
        Some(Value::Object(o)) => {
            if let Some(cdp) = o.get("cdp") {
                return parse_port(cdp)
                    .map(BrowserTarget::Cdp)
                    .ok_or_else(|| fail(format!("browser.cdp must be a port ({name})")));
            }
        }
        Some(_) => return Err(fail(format!("browser must be false or an object ({name})"))),
    }
    match obj.get("browser-cdp") {
        None => Ok(BrowserTarget::Default),
        Some(value) => parse_port(value)
            .map(BrowserTarget::Cdp)
            .ok_or_else(|| fail(format!("browser-cdp must be a port ({name})"))),
    }
}

fn parse_u32(value: Option<&Value>, field: &str, port: &str) -> Result<Option<u32>, CliError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .filter(|n| *n > 0)
            .map(Some)
            .ok_or_else(|| {
                fail(format!(
                    "{RESERVED_KEY}.windows.{port}.{field} must be a positive integer"
                ))
            }),
    }
}

fn parse_bool(value: Option<&Value>, field: &str) -> Result<Option<bool>, CliError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(fail(format!("{field} must be a boolean"))),
    }
}

pub fn parse_settings(raw: Option<&Value>) -> Result<BrowserSettings, CliError> {
    let Some(raw) = raw else {
        return Ok(BrowserSettings::default());
    };
    let obj = raw
        .as_object()
        .ok_or_else(|| fail(format!("{RESERVED_KEY} must be an object")))?;
    let maximize =
        parse_bool(obj.get("maximize"), &format!("{RESERVED_KEY}.maximize"))?.unwrap_or(false);
    let mut windows = BTreeMap::new();
    if let Some(list) = obj.get("windows") {
        let list = list
            .as_object()
            .ok_or_else(|| fail(format!("{RESERVED_KEY}.windows must be an object")))?;
        for (key, value) in list {
            let port = parse_port(&Value::String(key.clone()))
                .ok_or_else(|| fail(format!("{RESERVED_KEY}.windows key must be a port: {key}")))?;
            let w = value
                .as_object()
                .ok_or_else(|| fail(format!("{RESERVED_KEY}.windows.{key} must be an object")))?;
            let urls = match w.get("urls") {
                None => Vec::new(),
                Some(Value::Array(items)) => items
                    .iter()
                    .map(|u| {
                        u.as_str().map(str::to_string).ok_or_else(|| {
                            fail(format!(
                                "{RESERVED_KEY}.windows.{key}.urls must hold strings"
                            ))
                        })
                    })
                    .collect::<Result<_, _>>()?,
                Some(_) => {
                    return Err(fail(format!(
                        "{RESERVED_KEY}.windows.{key}.urls must be an array"
                    )));
                }
            };
            windows.insert(
                port,
                WindowSpec {
                    screen: parse_u32(w.get("screen"), "screen", key)?,
                    maximize: parse_bool(w.get("maximize"), &format!("{RESERVED_KEY}.windows.{key}.maximize"))?,
                    width: parse_u32(w.get("width"), "width", key)?.unwrap_or(DEFAULT_WIDTH),
                    height: parse_u32(w.get("height"), "height", key)?.unwrap_or(DEFAULT_HEIGHT),
                    urls,
                    default: parse_bool(w.get("default"), &format!("{RESERVED_KEY}.windows.{key}.default"))?
                        .unwrap_or(false),
                    autostart: match w.get("autostart") {
                        None => None,
                        Some(Value::String(text)) => Some(Autostart::parse(text).ok_or_else(|| {
                            fail(format!(
                                "{RESERVED_KEY}.windows.{key}.autostart must be auto, manual or block"
                            ))
                        })?),
                        Some(_) => {
                            return Err(fail(format!(
                                "{RESERVED_KEY}.windows.{key}.autostart must be auto, manual or block"
                            )))
                        }
                    },
                },
            );
        }
    }
    if windows.values().filter(|w| w.default).count() > 1 {
        return Err(fail(format!(
            "{RESERVED_KEY}: only one window may be default"
        )));
    }
    Ok(BrowserSettings { maximize, windows })
}

// ---------------------------------------------------------------------------
// Plan (pure)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesiredWindow {
    pub port: u16,
    pub screen: Option<u32>,
    pub maximize: bool,
    pub width: u32,
    pub height: u32,
    pub urls: Vec<String>,
    pub autostart: Autostart,
}

fn push_unique(list: &mut Vec<String>, url: String) {
    if !list.contains(&url) {
        list.push(url);
    }
}

/// Windows to run and the tabs each holds. Empty when `$browser` declares no window.
/// Once per boot (`boot` is true) a `manual` or `block` window is not launched.
pub fn plan_windows(config: &NormalizedConfig) -> Vec<DesiredWindow> {
    plan_windows_at(config, false)
}

pub fn plan_windows_at(config: &NormalizedConfig, boot: bool) -> Vec<DesiredWindow> {
    let settings = &config.browser;
    let Some(default_port) = settings.default_port() else {
        return Vec::new();
    };
    let mut windows: BTreeMap<u16, DesiredWindow> = settings
        .windows
        .iter()
        .map(|(port, w)| {
            (
                *port,
                DesiredWindow {
                    port: *port,
                    screen: w.screen,
                    maximize: w.maximize.unwrap_or(settings.maximize),
                    width: w.width,
                    height: w.height,
                    urls: w.urls.clone(),
                    autostart: w.autostart.unwrap_or_default(),
                },
            )
        })
        .collect();
    for (name, instance) in &config.instances {
        if !config.is_enabled(name) || config.get_port(name).is_empty() {
            continue;
        }
        let port = match instance.browser {
            BrowserTarget::Off => continue,
            BrowserTarget::Default => default_port,
            BrowserTarget::Cdp(port) => port,
        };
        let window = windows.entry(port).or_insert_with(|| DesiredWindow {
            port,
            screen: None,
            maximize: settings.maximize,
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            urls: Vec::new(),
            autostart: Autostart::Auto,
        });
        push_unique(&mut window.urls, local_url(name));
    }
    windows
        .into_values()
        .filter(|w| !(boot && matches!(w.autostart, Autostart::Manual | Autostart::Block)))
        .collect()
}

/// A `$browser.windows` key naming `port`, matching how `parse_settings` reads it.
pub fn window_key(key: &str) -> Option<u16> {
    parse_port(&Value::String(key.to_string()))
}

pub fn unit_name(port: u16) -> String {
    format!("{UNIT_PREFIX}{port}.service")
}

pub fn window_class(port: u16) -> String {
    format!("cdp-{port}")
}

pub fn profile_dir(port: u16) -> PathBuf {
    home()
        .join(".cache/browser/profiles")
        .join(port.to_string())
}

/// Chrome arguments without the start URLs: tabs change through CDP, never by relaunch.
pub fn launch_args(w: &DesiredWindow) -> Vec<String> {
    let mut args = vec![
        format!("--remote-debugging-port={}", w.port),
        format!("--user-data-dir={}", profile_dir(w.port).display()),
        format!("--class={}", window_class(w.port)),
        "--force-device-scale-factor=1".into(),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--disable-background-mode".into(),
        "--disable-dev-shm-usage".into(),
        "--disable-background-networking".into(),
    ];
    if w.maximize {
        args.push("--start-maximized".into());
    } else {
        args.push(format!("--window-size={},{}", w.width, w.height));
    }
    args
}

pub fn spec_hash(w: &DesiredWindow) -> String {
    fingerprint(&format!("{CHROME_BIN}\0{}", launch_args(w).join("\0")))
}

pub fn unit_description(w: &DesiredWindow) -> String {
    format!("executor browser {} spec={}", w.port, spec_hash(w))
}

/// Monitor priority → connector name, from `kscreen-doctor -j`.
pub fn outputs_by_priority(kscreen: &Value) -> BTreeMap<u32, String> {
    let mut map = BTreeMap::new();
    for output in kscreen["outputs"].as_array().into_iter().flatten() {
        if output["enabled"] != Value::Bool(true) {
            continue;
        }
        if let (Some(priority), Some(name)) = (output["priority"].as_u64(), output["name"].as_str())
        {
            map.insert(priority as u32, name.to_string());
        }
    }
    map
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct PlacementRule {
    pub output: Option<String>,
    pub maximize: bool,
}

pub fn placement_rules(
    windows: &[DesiredWindow],
    outputs: &BTreeMap<u32, String>,
) -> BTreeMap<String, PlacementRule> {
    windows
        .iter()
        .map(|w| {
            (
                window_class(w.port),
                PlacementRule {
                    output: w.screen.and_then(|s| outputs.get(&s).cloned()),
                    maximize: w.maximize,
                },
            )
        })
        .collect()
}

/// Resident KWin script: moves every window of a class to its output and maximizes the
/// main browser window (not pop-ups) as soon as KWin manages it, before its first paint,
/// so it never shows up elsewhere first.
pub fn placement_script(rules: &BTreeMap<String, PlacementRule>) -> String {
    let rules_json = serde_json::to_string(rules).unwrap();
    format!(
        r#"const rules = {rules_json};
function outputNamed(name) {{
    const list = workspace.screens;
    for (let i = 0; i < list.length; i++) if (list[i].name === name) return list[i];
    return null;
}}
function place(w) {{
    if (!w || !w.normalWindow) return;
    const rule = rules[String(w.resourceClass)];
    if (!rule) return;
    if (rule.output) {{
        const output = outputNamed(rule.output);
        if (output && w.output !== output) workspace.sendClientToScreen(w, output);
    }}
    if (rule.maximize && isMainWindow(w)) w.setMaximize(true, true);
}}
// X11 Chrome tags its main window "browser"; on Wayland there is no role, so the main
// window is the first one of its class (pop-ups such as sign-in windows come later).
function isMainWindow(w) {{
    const role = String(w.windowRole || "");
    if (role !== "") return role === "browser";
    const cls = String(w.resourceClass);
    const list = workspace.windowList();
    for (let i = 0; i < list.length; i++) {{
        const other = list[i];
        if (other !== w && other.normalWindow && String(other.resourceClass) === cls) return false;
    }}
    return true;
}}
workspace.windowAdded.connect(place);
workspace.screensChanged.connect(function () {{ workspace.windowList().forEach(place); }});
workspace.windowList().forEach(place);
"#
    )
}

pub fn url_host(url: &str) -> Option<String> {
    let rest = url.split_once("://")?.1;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    let host = authority
        .rsplit_once('@')
        .map(|(_, h)| h)
        .unwrap_or(authority);
    let host = host.split(':').next().unwrap_or(host);
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

#[derive(Debug, PartialEq, Eq)]
pub struct TabChanges {
    pub open: Vec<String>,
    pub close: Vec<String>,
}

/// `tabs` are (id, url) of page targets. Opens wanted URLs whose host has no tab, and
/// closes tabs whose host this window held last time but no longer wants. Tabs the user
/// opened stay, and the last tab is never closed (Chrome would exit with it).
pub fn tab_changes(
    tabs: &[(String, String)],
    wanted: &[String],
    previous: &[String],
) -> TabChanges {
    let hosts: BTreeSet<String> = tabs.iter().filter_map(|(_, url)| url_host(url)).collect();
    let open: Vec<String> = wanted
        .iter()
        .filter(|url| url_host(url).is_some_and(|h| !hosts.contains(&h)))
        .cloned()
        .collect();
    let wanted_hosts: BTreeSet<String> = wanted.iter().filter_map(|u| url_host(u)).collect();
    let dropped: BTreeSet<String> = previous
        .iter()
        .filter_map(|u| url_host(u))
        .filter(|h| !wanted_hosts.contains(h))
        .collect();
    let mut close: Vec<String> = tabs
        .iter()
        .filter(|(_, url)| url_host(url).is_some_and(|h| dropped.contains(&h)))
        .map(|(id, _)| id.clone())
        .collect();
    if open.is_empty() && close.len() >= tabs.len() {
        close.pop();
    }
    TabChanges { open, close }
}

// ---------------------------------------------------------------------------
// System calls
// ---------------------------------------------------------------------------

async fn run(program: &str, args: &[&str]) -> Option<(bool, String)> {
    let child = Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(COMMAND_TIMEOUT, child)
        .await
        .ok()?
        .ok()?;
    let text = if out.status.success() {
        String::from_utf8_lossy(&out.stdout).into_owned()
    } else {
        String::from_utf8_lossy(&out.stderr).into_owned()
    };
    Some((out.status.success(), text))
}

async fn systemctl(args: &[&str]) -> Option<(bool, String)> {
    let mut full = vec!["--user"];
    full.extend_from_slice(args);
    run("/usr/bin/systemctl", &full).await
}

pub async fn graphical_session_active() -> bool {
    matches!(
        systemctl(&["is-active", "graphical-session.target"]).await,
        Some((true, _))
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UnitState {
    pub active: bool,
    pub description: String,
    pub main_pid: u32,
}

pub async fn unit_state(port: u16) -> Option<UnitState> {
    let unit = unit_name(port);
    let (_, text) = systemctl(&[
        "show",
        &unit,
        "-p",
        "LoadState",
        "-p",
        "ActiveState",
        "-p",
        "Description",
        "-p",
        "MainPID",
    ])
    .await?;
    let props: HashMap<&str, &str> = text.lines().filter_map(|l| l.split_once('=')).collect();
    if props.get("LoadState").copied() != Some("loaded") {
        return None;
    }
    let active_state = props.get("ActiveState").copied().unwrap_or("");
    Some(UnitState {
        active: matches!(active_state, "active" | "activating" | "reloading"),
        description: props.get("Description").copied().unwrap_or("").to_string(),
        main_pid: props
            .get("MainPID")
            .and_then(|p| p.parse().ok())
            .unwrap_or(0),
    })
}

/// Ports of loaded `executor-browser-*` units.
pub async fn unit_ports() -> Vec<u16> {
    let pattern = format!("{UNIT_PREFIX}*.service");
    let Some((_, text)) =
        systemctl(&["list-units", "--all", "--plain", "--no-legend", &pattern]).await
    else {
        return Vec::new();
    };
    text.lines()
        .filter_map(|line| line.split_whitespace().next())
        .filter_map(|unit| {
            unit.strip_prefix(UNIT_PREFIX)?
                .strip_suffix(".service")?
                .parse()
                .ok()
        })
        .collect()
}

pub async fn stop_unit(port: u16) {
    let unit = unit_name(port);
    let _ = systemctl(&["stop", &unit]).await;
    let _ = systemctl(&["reset-failed", &unit]).await;
}

async fn prepare_profile(port: u16) {
    let dir = profile_dir(port);
    let _ = tokio::fs::create_dir_all(&dir).await;
    // A fresh start must not restore the last session on top of the start URLs.
    let _ = tokio::fs::remove_dir_all(dir.join("Default/Sessions")).await;
    // Same per-port theme colour as `browser open`; failure must not block the browser.
    let browser = home().join(".local/usr/bin/browser");
    if browser.exists() {
        let port = port.to_string();
        let dir = dir.display().to_string();
        let _ = run(
            &browser.display().to_string(),
            &["identity", "--port", &port, "--user-data", &dir],
        )
        .await;
    }
}

pub async fn start_unit(w: &DesiredWindow) -> Result<(), String> {
    let unit = unit_name(w.port);
    let _ = systemctl(&["stop", &unit]).await;
    let _ = systemctl(&["reset-failed", &unit]).await;
    prepare_profile(w.port).await;
    let description = unit_description(w);
    let syslog = format!("SyslogIdentifier=executor/browser-{}", w.port);
    let mut args: Vec<String> = vec![
        "--user".into(),
        format!("--unit={unit}"),
        format!("--description={description}"),
        "--collect".into(),
        "--quiet".into(),
        "-p".into(),
        "Restart=always".into(),
        "-p".into(),
        "RestartSec=2".into(),
        "-p".into(),
        "RestartSteps=5".into(),
        "-p".into(),
        "RestartMaxDelaySec=60".into(),
        "-p".into(),
        "TimeoutStopSec=5".into(),
        "-p".into(),
        "PartOf=graphical-session.target".into(),
        "-p".into(),
        "After=graphical-session.target".into(),
        "-p".into(),
        syslog,
        "--".into(),
        CHROME_BIN.into(),
    ];
    args.extend(launch_args(w));
    args.extend(w.urls.iter().cloned());
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    match run("/usr/bin/systemd-run", &refs).await {
        Some((true, _)) => Ok(()),
        Some((false, err)) => Err(err.trim().to_string()),
        None => Err("systemd-run timed out".into()),
    }
}

/// Same as the old chrome.service ExecStartPre: open the KDE wallet so Chrome's
/// password store does not prompt or fall back to basic storage. A locked wallet blocks
/// this call on the password dialog, so it gets a long timeout of its own, and the caller
/// must not launch Chrome until it reports the wallet open (handle >= 0).
async fn open_wallet() -> bool {
    let child = Command::new("/bin/sh")
        .args([
            "-c",
            "wallet=$(/usr/bin/qdbus6 org.kde.kwalletd6 /modules/kwalletd6 org.kde.KWallet.localWallet) && exec /usr/bin/qdbus6 org.kde.kwalletd6 /modules/kwalletd6 org.kde.KWallet.open \"$wallet\" 0 executor-browser",
        ])
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let Ok(Ok(out)) = tokio::time::timeout(WALLET_OPEN_TIMEOUT, child).await else {
        return false;
    };
    out.status.success()
        && String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse::<i32>()
            .is_ok_and(|handle| handle >= 0)
}

/// The display variables a GUI child needs: this process's own, else the session's from
/// `systemctl --user show-environment` (`KEY=value` lines). `None` when neither has a display.
/// executor.service starts before the desktop login, so its own environment usually lacks them.
pub fn child_display_env(
    shown: &str,
    own: impl Fn(&str) -> Option<String>,
) -> Option<Vec<(String, String)>> {
    const KEYS: [&str; 3] = ["WAYLAND_DISPLAY", "DISPLAY", "XAUTHORITY"];
    let session: HashMap<&str, &str> = shown
        .lines()
        .filter_map(|line| line.split_once('='))
        .filter(|(key, value)| KEYS.contains(key) && !value.is_empty())
        .collect();
    let mut env = Vec::new();
    for key in KEYS {
        if own(key).is_some_and(|value| !value.is_empty()) {
            continue;
        }
        if let Some(value) = session.get(key) {
            env.push((key.to_string(), value.to_string()));
        }
    }
    let has = |key: &str| {
        own(key).is_some_and(|value| !value.is_empty()) || env.iter().any(|(k, _)| k == key)
    };
    (has("WAYLAND_DISPLAY") || has("DISPLAY")).then_some(env)
}

async fn kscreen_outputs() -> BTreeMap<u32, String> {
    let shown = match systemctl(&["show-environment"]).await {
        Some((true, text)) => text,
        _ => String::new(),
    };
    // kscreen-doctor aborts (and dumps core) without a display: skip it rather than crash
    // every reconcile tick; placement then falls back to no monitor priorities.
    let Some(env) = child_display_env(&shown, |key| std::env::var(key).ok()) else {
        return BTreeMap::new();
    };
    let child = Command::new("/usr/bin/kscreen-doctor")
        .arg("-j")
        .envs(env)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let result = tokio::time::timeout(COMMAND_TIMEOUT, child)
        .await
        .ok()
        .and_then(Result::ok)
        .map(|out| {
            (
                out.status.success(),
                String::from_utf8_lossy(&out.stdout).into_owned(),
            )
        });
    match result {
        Some((true, text)) => serde_json::from_str::<Value>(&text)
            .map(|v| outputs_by_priority(&v))
            .unwrap_or_default(),
        _ => BTreeMap::new(),
    }
}

async fn kwin(method: &str, args: &[&str]) -> Option<(bool, String)> {
    let mut full = vec![
        "call",
        "--session",
        "--dest",
        "org.kde.KWin",
        "--object-path",
        "/Scripting",
        "--method",
        method,
    ];
    full.extend_from_slice(args);
    run("/usr/bin/gdbus", &full).await
}

async fn kwin_script_loaded() -> bool {
    matches!(
        kwin("org.kde.kwin.Scripting.isScriptLoaded", &[KWIN_PLUGIN]).await,
        Some((true, out)) if out.contains("true")
    )
}

async fn load_kwin_script(source: &str) -> Result<(), String> {
    let dir = state_dir();
    let _ = tokio::fs::create_dir_all(&dir).await;
    let path = dir.join(format!("{KWIN_PLUGIN}.js"));
    tokio::fs::write(&path, source)
        .await
        .map_err(|e| e.to_string())?;
    let _ = kwin("org.kde.kwin.Scripting.unloadScript", &[KWIN_PLUGIN]).await;
    let path = path.display().to_string();
    match kwin("org.kde.kwin.Scripting.loadScript", &[&path, KWIN_PLUGIN]).await {
        Some((true, out)) if !out.contains("-1") => {}
        Some((_, out)) => return Err(format!("KWin loadScript: {}", out.trim())),
        None => return Err("KWin loadScript timed out".into()),
    }
    match kwin("org.kde.kwin.Scripting.start", &[]).await {
        Some((true, _)) => Ok(()),
        _ => Err("KWin Scripting.start failed".into()),
    }
}

fn cdp_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap_or_default()
}

async fn cdp_tabs(port: u16) -> Option<Vec<(String, String)>> {
    let text = cdp_client()
        .get(format!("http://127.0.0.1:{port}/json/list"))
        .send()
        .await
        .ok()?
        .text()
        .await
        .ok()?;
    let list: Value = serde_json::from_str(&text).ok()?;
    Some(
        list.as_array()?
            .iter()
            .filter(|t| t["type"] == "page")
            .filter_map(|t| {
                Some((
                    t["id"].as_str()?.to_string(),
                    t["url"].as_str()?.to_string(),
                ))
            })
            .collect(),
    )
}

/// Opens tabs in the background (`Target.createTarget`), so a config edit never steals
/// the tab the user is looking at.
async fn cdp_open(port: u16, urls: &[String]) -> Result<(), String> {
    let text = cdp_client()
        .get(format!("http://127.0.0.1:{port}/json/version"))
        .send()
        .await
        .map_err(|e| e.to_string())?
        .text()
        .await
        .map_err(|e| e.to_string())?;
    let version: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let ws_url = version["webSocketDebuggerUrl"]
        .as_str()
        .ok_or("no webSocketDebuggerUrl")?
        .to_string();
    let (mut ws, _) = tokio::time::timeout(
        Duration::from_secs(3),
        tokio_tungstenite::connect_async(ws_url),
    )
    .await
    .map_err(|_| "CDP connect timed out".to_string())?
    .map_err(|e| e.to_string())?;
    for (i, url) in urls.iter().enumerate() {
        let id = i as u64 + 1;
        let msg = serde_json::json!({
            "id": id,
            "method": "Target.createTarget",
            "params": {"url": url, "background": true},
        });
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            msg.to_string(),
        ))
        .await
        .map_err(|e| e.to_string())?;
        let reply = tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(Ok(frame)) = ws.next().await {
                if let Ok(text) = frame.to_text()
                    && let Ok(v) = serde_json::from_str::<Value>(text)
                    && v["id"] == id
                {
                    return Some(v);
                }
            }
            None
        })
        .await
        .ok()
        .flatten();
        if let Some(err) = reply.as_ref().and_then(|v| v.get("error")) {
            return Err(err.to_string());
        }
    }
    let _ = ws.close(None).await;
    Ok(())
}

async fn cdp_close(port: u16, id: &str) {
    let _ = cdp_client()
        .get(format!("http://127.0.0.1:{port}/json/close/{id}"))
        .send()
        .await;
}

// ---------------------------------------------------------------------------
// Reconciler
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct Synced {
    pid: u32,
    urls: Vec<String>,
}

#[derive(Default)]
pub struct BrowserReconciler {
    graphical: bool,
    wallet_opened: bool,
    wallet_waiting: bool,
    kwin_source: Option<String>,
    /// Spec hash this process last launched or adopted per port. A unit that is gone while
    /// its hash still matches was stopped on purpose (`browser close`, `executor browser
    /// stop`) and stays stopped until its spec changes, `executor browser start` (a fresh
    /// reconciler) or the next executor or graphical session.
    launched: HashMap<u16, String>,
    synced: HashMap<u16, Synced>,
}

fn log(message: impl AsRef<str>) {
    eprintln!("[executor] browser: {}", message.as_ref());
}

impl BrowserReconciler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns whether the graphical session is up (the caller ticks faster until it is).
    pub async fn tick(&mut self, config: &NormalizedConfig) -> bool {
        self.tick_at(config, false).await
    }

    /// `boot` is the first pass of an `executor run` that found no `boot-applied` marker:
    /// windows set to `manual` or `block` are not launched.
    pub async fn tick_at(&mut self, config: &NormalizedConfig, boot: bool) -> bool {
        self.tick_scoped(config, boot, None).await
    }

    /// One window only: `executor browser start <port>` must not bring back a sibling window
    /// that was stopped on purpose, and never stops the others.
    pub async fn tick_port(&mut self, config: &NormalizedConfig, port: u16) -> bool {
        self.tick_scoped(config, false, Some(port)).await
    }

    async fn tick_scoped(
        &mut self,
        config: &NormalizedConfig,
        boot: bool,
        only: Option<u16>,
    ) -> bool {
        let planned = plan_windows_at(config, boot);
        if only.is_some() && !graphical_session_active().await {
            return false;
        }
        let windows = planned;
        if only.is_none() && windows.is_empty() {
            // Only windows this process ran: a run without `$browser` (tests, another
            // config) must never stop browsers it does not own.
            for port in std::mem::take(&mut self.launched).into_keys() {
                log(format!("stopping {} (no $browser window)", unit_name(port)));
                stop_unit(port).await;
            }
            self.synced.clear();
            return true;
        }
        if !graphical_session_active().await {
            if self.graphical {
                log("graphical session ended; waiting for the next one");
            }
            *self = Self::default();
            return false;
        }
        self.graphical = true;

        let outputs = kscreen_outputs().await;
        let source = placement_script(&placement_rules(&windows, &outputs));
        if self.kwin_source.as_deref() != Some(source.as_str()) || !kwin_script_loaded().await {
            match load_kwin_script(&source).await {
                Ok(()) => self.kwin_source = Some(source),
                Err(err) => log(format!("window placement unavailable: {err}")),
            }
        }
        if !self.wallet_opened {
            // Chrome must not start before the wallet is unlocked; retry on the fast tick.
            if !open_wallet().await {
                if !self.wallet_waiting {
                    log("KDE wallet not open yet; holding browser launch");
                    self.wallet_waiting = true;
                }
                return false;
            }
            self.wallet_opened = true;
            self.wallet_waiting = false;
        }

        if let Some(port) = only {
            for w in windows.iter().filter(|w| w.port == port) {
                self.reconcile_window(w).await;
            }
            return true;
        }
        for w in &windows {
            self.reconcile_window(w).await;
        }
        let wanted: BTreeSet<u16> = windows.iter().map(|w| w.port).collect();
        for port in unit_ports().await {
            if !wanted.contains(&port) {
                log(format!("stopping {} (window removed)", unit_name(port)));
                stop_unit(port).await;
                self.launched.remove(&port);
                self.synced.remove(&port);
            }
        }
        true
    }

    /// Launches one window regardless of the "stopped on purpose" memory, so
    /// `executor browser start <port>` brings back a window this process stopped.
    pub async fn launch_window(&mut self, w: &DesiredWindow) {
        self.launch(w, spec_hash(w)).await;
    }

    async fn reconcile_window(&mut self, w: &DesiredWindow) {
        let hash = spec_hash(w);
        let state = unit_state(w.port).await;
        match state {
            Some(state) if state.active && state.description.ends_with(&format!("spec={hash}")) => {
                self.launched.insert(w.port, hash);
                self.sync_tabs(w, state.main_pid).await;
            }
            Some(state) if state.active => {
                log(format!(
                    "relaunching {} (launch spec changed)",
                    unit_name(w.port)
                ));
                self.launch(w, hash).await;
            }
            _ if self.launched.get(&w.port) == Some(&hash) => {}
            _ => self.launch(w, hash).await,
        }
    }

    async fn launch(&mut self, w: &DesiredWindow, hash: String) {
        match start_unit(w).await {
            Ok(()) => {
                log(format!(
                    "started {} ({} tabs)",
                    unit_name(w.port),
                    w.urls.len()
                ));
                let pid = unit_state(w.port).await.map(|s| s.main_pid).unwrap_or(0);
                self.synced.insert(
                    w.port,
                    Synced {
                        pid,
                        urls: w.urls.clone(),
                    },
                );
            }
            Err(err) => log(format!("cannot start {}: {err}", unit_name(w.port))),
        }
        self.launched.insert(w.port, hash);
    }

    async fn sync_tabs(&mut self, w: &DesiredWindow, pid: u32) {
        let previous = match self.synced.get(&w.port) {
            Some(s) if s.pid == pid && s.urls == w.urls => return,
            Some(s) if s.pid == pid => s.urls.clone(),
            // Adopted, or Chrome restarted with its launch URLs: open what is missing only.
            _ => Vec::new(),
        };
        let Some(tabs) = cdp_tabs(w.port).await else {
            return;
        };
        let changes = tab_changes(&tabs, &w.urls, &previous);
        if !changes.open.is_empty()
            && let Err(err) = cdp_open(w.port, &changes.open).await
        {
            log(format!("cannot open tabs on {}: {err}", w.port));
            return;
        }
        for id in &changes.close {
            cdp_close(w.port, id).await;
        }
        if !changes.open.is_empty() || !changes.close.is_empty() {
            log(format!(
                "{}: opened {}, closed {}",
                w.port,
                changes.open.len(),
                changes.close.len()
            ));
        }
        self.synced.insert(
            w.port,
            Synced {
                pid,
                urls: w.urls.clone(),
            },
        );
    }
}

/// Runs the reconciler beside the process supervisor; `update` hands it each new config
/// and `poke` asks for a pass (SIGHUP, safety poll). It never blocks dev servers.
#[derive(Clone)]
pub struct BrowserHandle {
    config: Arc<Mutex<Option<NormalizedConfig>>>,
    notify: Arc<Notify>,
    /// First pass uses the boot plan when this `executor run` applied the boot policy.
    boot: Arc<Mutex<bool>>,
}

impl BrowserHandle {
    pub fn spawn() -> Self {
        let handle = Self {
            config: Arc::new(Mutex::new(None)),
            notify: Arc::new(Notify::new()),
            boot: Arc::new(Mutex::new(false)),
        };
        let task = handle.clone();
        tokio::spawn(async move {
            let mut reconciler = BrowserReconciler::new();
            let mut wait = IDLE_TICK;
            loop {
                let config = task.config.lock().unwrap().clone();
                let boot = std::mem::take(&mut *task.boot.lock().unwrap());
                if let Some(config) = config {
                    wait = if reconciler.tick_at(&config, boot).await {
                        IDLE_TICK
                    } else {
                        WAIT_GRAPHICAL_TICK
                    };
                }
                let _ = tokio::time::timeout(wait, task.notify.notified()).await;
            }
        });
        handle
    }

    pub fn update(&self, config: &NormalizedConfig) {
        *self.config.lock().unwrap() = Some(config.clone());
        self.notify.notify_one();
    }

    /// The next pass is the boot pass: `manual`/`block` windows stay down.
    pub fn set_boot(&self) {
        *self.boot.lock().unwrap() = true;
    }

    pub fn poke(&self) {
        self.notify.notify_one();
    }
}
