//! Google AI (Antigravity CLI) quota windows from the stock `agy usage --json`.
//!
//! The credential is the CLI's own login in each account's `ANTIGRAVITY_HOME`
//! (OS keyring, or a token file over SSH). The probe never reads it: it runs
//! `agy usage --json` once per configured account home and maps the reported
//! quota buckets. API-key sign-in has no subscription quota and reports an
//! error instead.

use std::process::Command;
use std::time::Duration;

use serde_json::Value;

use crate::cache::{ProviderState, UsageWindow};
use crate::core::ProbeOutcome;
use crate::iso::parse_iso_unix;

/// How long one `agy usage` may take before the account reads as unknown.
pub const COMMAND_TIMEOUT: Duration = Duration::from_secs(18);

/// The CLI binary unless `AGY_BIN` overrides it.
pub fn bin() -> String {
    std::env::var("AGY_BIN").unwrap_or_else(|_| "agy".to_string())
}

/// One configured account: the label the board shows and the `ANTIGRAVITY_HOME`
/// the CLI reads its sign-in from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Account {
    pub label: String,
    pub home: String,
}

/// `key=home` pairs joined by commas. The key is the card's account label, so
/// it is lowercased and must be 1..=32 of `[a-z0-9-]`. A bare `home` is accepted
/// only as the single first account and gets the label from its directory
/// name. Unknown shapes are skipped.
pub fn parse_accounts(raw: &str) -> Vec<Account> {
    raw.split(',')
        .filter_map(|entry| {
            let entry = entry.trim();
            if entry.is_empty() {
                return None;
            }
            let (label, home) = match entry.split_once('=') {
                Some((label, home)) => {
                    let label: String = label
                        .trim()
                        .to_ascii_lowercase()
                        .chars()
                        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '-')
                        .collect();
                    if label.is_empty() || label.len() > 32 {
                        return None;
                    }
                    (label, home.trim())
                }
                None => {
                    let home = entry;
                    let label = std::path::Path::new(home)
                        .file_name()
                        .and_then(|name| name.to_str())?
                        .to_ascii_lowercase();
                    (label, home)
                }
            };
            if home.is_empty() || !std::path::Path::new(home).is_absolute() {
                return None;
            }
            Some(Account {
                label,
                home: home.to_string(),
            })
        })
        .collect()
}

/// Cache key for one account: the label plus a fingerprint of its home path,
/// never the path or any secret.
pub fn cache_key(account: &Account) -> String {
    format!(
        "google-ai:{}:{}",
        account.label,
        crate::auth::fingerprint(&account.home)
    )
}

pub fn probe(account: &Account) -> ProbeOutcome {
    probe_with(account, &bin())
}

/// Probe one account using `bin_name` (tests pass a script).
pub fn probe_with(account: &Account, bin_name: &str) -> ProbeOutcome {
    let key = cache_key(account);
    if account.home.trim().is_empty() {
        return unknown(key, "config");
    }
    let stdout = match run_usage(bin_name, &account.home) {
        Ok(stdout) => stdout,
        Err(RunError::Failed) => return unknown(key, "command"),
        Err(RunError::TimedOut) => return unknown(key, "timeout"),
    };
    let json: Value = match serde_json::from_str(stdout.trim()) {
        Ok(value) => value,
        Err(_) => return unknown(key, "usage"),
    };
    outcome_from_json(key, &json)
}

enum RunError {
    Failed,
    TimedOut,
}

fn run_usage(bin_name: &str, home: &str) -> Result<String, RunError> {
    let mut child = Command::new(bin_name)
        .args(["usage", "--json"])
        .env("ANTIGRAVITY_HOME", home)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|_| RunError::Failed)?;
    let deadline = std::time::Instant::now() + COMMAND_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = child.wait_with_output().map_err(|_| RunError::Failed)?;
                if !status.success() {
                    return Err(RunError::Failed);
                }
                return String::from_utf8(output.stdout).map_err(|_| RunError::Failed);
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(RunError::TimedOut);
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(_) => return Err(RunError::Failed),
        }
    }
}

/// The `agy usage --json` payload → probe outcome. Pure so fixtures drive it.
pub fn outcome_from_json(key: String, json: &Value) -> ProbeOutcome {
    if json.get("status").and_then(Value::as_str).unwrap_or("") != "SUCCESS" {
        let message = json
            .get("error")
            .and_then(Value::as_str)
            .or_else(|| json.get("response").and_then(Value::as_str))
            .unwrap_or("");
        return unknown(
            key,
            if is_api_key_sign_in(message) {
                "no-quota"
            } else {
                "usage"
            },
        );
    }
    let windows = parse_windows(json);
    if windows.is_empty() {
        return unknown(key, "empty");
    }
    let exhausted = all_groups_exhausted(&windows);
    let reset_at = if exhausted {
        windows
            .iter()
            .filter(|w| w.used_percent >= 100.0)
            .filter_map(|w| w.reset_at)
            .min()
    } else {
        None
    }
    .or_else(|| windows.iter().filter_map(|w| w.reset_at).min());
    ProbeOutcome {
        plan: None,
        cache_key: key,
        state: if exhausted {
            ProviderState::Exhausted
        } else {
            ProviderState::Available
        },
        reason: if exhausted {
            Some("window".into())
        } else {
            None
        },
        reset_at,
        remaining_credits: None,
        windows,
        tickets: Vec::new(),
        renews_at: None,
        spend_days: None,
    }
}

/// Quota groups are independent (Gemini vs Claude and GPT), so the account is
/// exhausted only when every reported group has a spent window. Single-group
/// windows carry no prefix and fall into one group (`""`).
fn all_groups_exhausted(windows: &[UsageWindow]) -> bool {
    let mut groups = std::collections::BTreeMap::<&str, bool>::new();
    for window in windows {
        let group = window
            .name
            .rsplit_once(' ')
            .map_or("", |(prefix, _)| prefix);
        let full = groups.entry(group).or_insert(false);
        if window.used_percent >= 100.0 {
            *full = true;
        }
    }
    !groups.is_empty() && groups.values().all(|&full| full)
}

fn unknown(cache_key: String, reason: &str) -> ProbeOutcome {
    ProbeOutcome {
        plan: None,
        cache_key,
        state: ProviderState::Unknown,
        reason: Some(reason.to_string()),
        reset_at: None,
        remaining_credits: None,
        windows: Vec::new(),
        tickets: Vec::new(),
        renews_at: None,
        spend_days: None,
    }
}

fn is_api_key_sign_in(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("gemini_api_key") || lower.contains("api key") || lower.contains("api-key")
}

/// The quota buckets as board windows. A single group keeps plain `5h` and
/// `weekly`; more than one group prefixes each label with the group name
/// (`Gemini`, `Claude and GPT`) so two `weekly` rows stay distinct.
pub fn parse_windows(json: &Value) -> Vec<UsageWindow> {
    let Some(groups) = json
        .get("command")
        .and_then(|c| c.get("name"))
        .and_then(|n| n.as_str())
        .filter(|name| *name == "usage")
        .and_then(|_| {
            json.pointer("/command/data/groups")
                .and_then(Value::as_array)
        })
    else {
        return Vec::new();
    };
    let multi = groups.len() > 1;
    let mut windows = Vec::new();
    for group in groups {
        let group_label = group
            .get("name")
            .and_then(Value::as_str)
            .map(format_group_label)
            .unwrap_or_default();
        let Some(buckets) = group.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        for bucket in buckets {
            if bucket
                .get("disabled")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                continue;
            }
            let period = bucket
                .get("window")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|period| !period.is_empty())
                .unwrap_or("window");
            let name = if multi && !group_label.is_empty() {
                format!("{group_label} {}", short_period(period))
            } else {
                short_period(period).to_string()
            };
            let remaining = bucket.get("remaining_fraction").and_then(Value::as_f64);
            let Some(remaining) = remaining.filter(|value| value.is_finite()) else {
                continue;
            };
            let used = ((1.0 - remaining) * 100.0).clamp(0.0, 100.0);
            let reset_at = bucket
                .get("reset_time")
                .and_then(Value::as_str)
                .and_then(parse_iso_unix)
                .filter(|ts| *ts > 0);
            windows.push(UsageWindow {
                name,
                used_percent: used,
                reset_at,
                limit_cents: None,
            });
        }
    }
    windows
}

/// `Gemini Models` → `Gemini`, `Claude and GPT models` → `Claude and GPT`.
fn format_group_label(name: &str) -> String {
    let trimmed = name.trim();
    let without = trimmed
        .strip_suffix(" Models")
        .or_else(|| trimmed.strip_suffix(" models"))
        .unwrap_or(trimmed);
    without.trim().to_string()
}

fn short_period(window: &str) -> &str {
    if window.eq_ignore_ascii_case("weekly") {
        "weekly"
    } else if window.eq_ignore_ascii_case("5h") {
        "5h"
    } else {
        window
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const WEEKLY_RESET: &str = "2026-12-26T05:36:36Z";
    const FIVE_H_RESET: &str = "2026-12-19T15:36:36Z";

    fn usage(groups: Value) -> Value {
        json!({
            "conversation_id": "",
            "status": "SUCCESS",
            "command": { "name": "usage", "data": { "groups": groups } }
        })
    }

    #[test]
    fn parse_accounts_reads_label_and_absolute_home_pairs() {
        let accounts = parse_accounts(
            " Lemon=/home/easydev/.gemini/antigravity-cli , work=/home/easydev/alt-agy ",
        );
        assert_eq!(
            accounts,
            vec![
                Account {
                    label: "lemon".into(),
                    home: "/home/easydev/.gemini/antigravity-cli".into()
                },
                Account {
                    label: "work".into(),
                    home: "/home/easydev/alt-agy".into()
                },
            ]
        );
    }

    #[test]
    fn parse_accounts_skips_relative_homes_and_bad_labels() {
        assert!(parse_accounts("").is_empty());
        assert!(parse_accounts(" , , ").is_empty());
        assert!(parse_accounts("relative/path").is_empty());
        assert!(parse_accounts("bad_label=x=/home/a").is_empty());
        let one = parse_accounts("/home/easydev/.gemini/antigravity-cli");
        assert_eq!(one[0].label, "antigravity-cli");
    }

    #[test]
    fn cache_key_carries_label_and_home_fingerprint_not_the_path() {
        let account = Account {
            label: "lemon".into(),
            home: "/home/easydev/.gemini/antigravity-cli".into(),
        };
        let key = cache_key(&account);
        assert!(key.starts_with("google-ai:lemon:"));
        assert!(!key.contains("easydev"));
        assert_ne!(
            key,
            cache_key(&Account {
                label: "lemon".into(),
                home: "/home/easydev/other".into()
            })
        );
    }

    #[test]
    fn live_shape_maps_two_groups_to_four_windows() {
        let json = usage(json!([
            {
                "name": "Gemini Models",
                "buckets": [
                    { "id": "gemini-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 0.9641523361206055, "reset_time": WEEKLY_RESET },
                    { "id": "gemini-5h", "name": "Five Hour Limit Remaining", "window": "5h", "remaining_fraction": 0.9752507209777832, "reset_time": FIVE_H_RESET }
                ]
            },
            {
                "name": "Claude and GPT models",
                "buckets": [
                    { "id": "3p-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 1 },
                    { "id": "3p-5h", "name": "Five Hour Limit Remaining", "window": "5h", "remaining_fraction": 1 }
                ]
            }
        ]));
        let outcome = outcome_from_json(
            cache_key(&Account {
                label: "lemon".into(),
                home: "/home/x".into(),
            }),
            &json,
        );
        assert_eq!(outcome.state, ProviderState::Available);
        let names: Vec<&str> = outcome.windows.iter().map(|w| w.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "Gemini weekly",
                "Gemini 5h",
                "Claude and GPT weekly",
                "Claude and GPT 5h"
            ]
        );
        let weekly = &outcome.windows[0];
        assert!((weekly.used_percent - 3.584766).abs() < 0.01);
        assert_eq!(weekly.reset_at, parse_iso_unix(WEEKLY_RESET));
        let five = &outcome.windows[1];
        assert!((five.used_percent - 2.474928).abs() < 0.01);
        assert_eq!(five.reset_at, parse_iso_unix(FIVE_H_RESET));
        assert_eq!(outcome.windows[2].used_percent, 0.0);
        assert_eq!(outcome.windows[2].reset_at, None);
    }

    #[test]
    fn a_single_group_keeps_plain_window_names() {
        let json = usage(json!([{
            "name": "Gemini Models",
            "buckets": [
                { "id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.7, "reset_time": WEEKLY_RESET }
            ]
        }]));
        let windows = parse_windows(&json);
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].name, "weekly");
        assert!((windows[0].used_percent - 30.0).abs() < 0.001);
    }

    #[test]
    fn exhausted_when_a_window_in_the_only_group_is_full() {
        let json = usage(json!([{
            "name": "Gemini Models",
            "buckets": [
                { "id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.0, "reset_time": WEEKLY_RESET },
                { "id": "gemini-5h", "window": "5h", "remaining_fraction": 0.5, "reset_time": FIVE_H_RESET }
            ]
        }]));
        let outcome = outcome_from_json("google-ai:lemon:x".into(), &json);
        assert_eq!(outcome.state, ProviderState::Exhausted);
        assert_eq!(outcome.reason.as_deref(), Some("window"));
        assert_eq!(outcome.reset_at, parse_iso_unix(WEEKLY_RESET));
    }

    #[test]
    fn available_when_only_one_group_is_exhausted() {
        let json = usage(json!([
            {
                "name": "Gemini Models",
                "buckets": [
                    { "id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.56, "reset_time": WEEKLY_RESET },
                    { "id": "gemini-5h", "window": "5h", "remaining_fraction": 0.95, "reset_time": FIVE_H_RESET }
                ]
            },
            {
                "name": "Claude and GPT models",
                "buckets": [
                    { "id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.45, "reset_time": WEEKLY_RESET },
                    { "id": "3p-5h", "window": "5h", "remaining_fraction": 0.0, "reset_time": FIVE_H_RESET }
                ]
            }
        ]));
        let outcome = outcome_from_json("google-ai:lemon:x".into(), &json);
        assert_eq!(outcome.state, ProviderState::Available);
        assert_eq!(outcome.reason, None);
    }

    #[test]
    fn exhausted_when_every_group_has_a_spent_window() {
        let json = usage(json!([
            {
                "name": "Gemini Models",
                "buckets": [
                    { "id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.0, "reset_time": WEEKLY_RESET },
                    { "id": "gemini-5h", "window": "5h", "remaining_fraction": 0.95, "reset_time": FIVE_H_RESET }
                ]
            },
            {
                "name": "Claude and GPT models",
                "buckets": [
                    { "id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.45, "reset_time": WEEKLY_RESET },
                    { "id": "3p-5h", "window": "5h", "remaining_fraction": 0.0, "reset_time": FIVE_H_RESET }
                ]
            }
        ]));
        let outcome = outcome_from_json("google-ai:lemon:x".into(), &json);
        assert_eq!(outcome.state, ProviderState::Exhausted);
        assert_eq!(outcome.reason.as_deref(), Some("window"));
    }

    #[test]
    fn disabled_buckets_and_epoch_resets_are_dropped() {
        let json = usage(json!([{
            "name": "Claude and GPT models",
            "buckets": [
                { "id": "3p-weekly", "window": "weekly", "remaining_fraction": 1, "disabled": true },
                { "id": "3p-5h", "window": "5h", "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z" }
            ]
        }]));
        let windows = parse_windows(&json);
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].name, "5h");
        assert_eq!(windows[0].reset_at, None);
    }

    #[test]
    fn api_key_error_is_no_quota_and_other_errors_are_unknown() {
        let api_key = json!({
            "status": "ERROR",
            "error": "/usage is not supported when authenticated with GEMINI_API_KEY"
        });
        let outcome = outcome_from_json("google-ai:lemon:x".into(), &api_key);
        assert_eq!(outcome.state, ProviderState::Unknown);
        assert_eq!(outcome.reason.as_deref(), Some("no-quota"));

        let broken = json!({ "status": "ERROR", "error": "Authentication required" });
        let outcome = outcome_from_json("google-ai:lemon:x".into(), &broken);
        assert_eq!(outcome.state, ProviderState::Unknown);
        assert_eq!(outcome.reason.as_deref(), Some("usage"));
    }

    #[test]
    fn empty_groups_and_missing_command_are_unknown_empty() {
        let empty = usage(json!([]));
        let outcome = outcome_from_json("google-ai:lemon:x".into(), &empty);
        assert_eq!(outcome.state, ProviderState::Unknown);
        assert_eq!(outcome.reason.as_deref(), Some("empty"));

        let missing = json!({ "status": "SUCCESS" });
        let outcome = outcome_from_json("google-ai:lemon:x".into(), &missing);
        assert_eq!(outcome.reason.as_deref(), Some("empty"));
    }

    #[test]
    fn a_failed_command_is_unknown_command() {
        let account = Account {
            label: "lemon".into(),
            home: "/home/x".into(),
        };
        let outcome = probe_with(&account, "/nonexistent/agy-does-not-exist");
        assert_eq!(outcome.state, ProviderState::Unknown);
        assert_eq!(outcome.reason.as_deref(), Some("command"));
    }

    #[test]
    fn a_fixture_cli_output_is_probed_with_its_home() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("agy");
        let args_file = dir.path().join("args.txt");
        let home_file = dir.path().join("home.txt");
        let json = usage(json!([{
            "name": "Gemini Models",
            "buckets": [
                { "id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.5, "reset_time": WEEKLY_RESET }
            ]
        }]));
        std::fs::write(
            &script,
            format!(
                "#!/usr/bin/env bash\nprintf '%s\\n' \"$@\" > '{}'\nprintf '%s' \"$ANTIGRAVITY_HOME\" > '{}'\nprintf '%s' '{}'\n",
                args_file.display(),
                home_file.display(),
                json // JSON has no single quotes; safe in the script's single-quoted printf
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let account = Account {
            label: "lemon".into(),
            home: "/home/easydev/.gemini/antigravity-cli".into(),
        };
        let outcome = probe_with(&account, script.to_str().unwrap());
        assert_eq!(outcome.state, ProviderState::Available);
        assert_eq!(outcome.windows.len(), 1);
        assert_eq!(outcome.windows[0].name, "weekly");
        let args = std::fs::read_to_string(&args_file).unwrap();
        assert!(args.contains("usage"));
        assert!(args.contains("--json"));
        assert_eq!(
            std::fs::read_to_string(&home_file).unwrap(),
            "/home/easydev/.gemini/antigravity-cli"
        );
    }
}
