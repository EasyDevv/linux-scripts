use std::fs;
use std::process::Command;
use tempfile::TempDir;

#[test]
fn status_reports_blocked() {
    let dir = TempDir::new().unwrap();
    let config_dir = dir.path().join("systemd/user");
    let runtime_dir = dir.path().join("runtime");
    fs::create_dir_all(&config_dir).unwrap();
    fs::create_dir_all(runtime_dir.join("executor")).unwrap();
    let name = format!("blocked-{}", std::process::id());
    fs::write(
        config_dir.join("executor.json"),
        format!(r#"{{ "{name}": {{ "dir": "/tmp", "cmd": "sleep 5 --port 49123" }} }}"#),
    )
    .unwrap();
    fs::write(
        runtime_dir.join("executor/runtime.json"),
        format!(
            r#"{{ "version": 1, "supervisor": {{ "pid": 1, "version": "0.1.0", "startedAt": 0 }}, "instances": {{ "{name}": {{ "name": "{name}", "state": "blocked", "pid": 0, "startedAt": null, "restartAttempts": 0, "nextRetryAt": null, "lastExit": null, "lastError": "working directory is unavailable" }} }}, "proxy": {{ "pendingRequests": 0, "pendingWebSockets": 0 }} }}"#
        ),
    )
    .unwrap();

    let bin = env!("CARGO_BIN_EXE_executor");
    let output = Command::new(bin)
        .args(["status", &name])
        .env("XDG_CONFIG_HOME", dir.path())
        .env("XDG_RUNTIME_DIR", &runtime_dir)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(0), "{stderr}");
    assert!(!stderr.contains("Unhandled"));
    assert!(stdout.contains("runtime: blocked"), "{stdout}");
    assert!(
        stdout.contains("last error: working directory is unavailable"),
        "{stdout}"
    );
}

fn run_executor(
    dir: &std::path::Path,
    runtime_dir: &std::path::Path,
    args: &[&str],
) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_executor"))
        .args(args)
        .env("XDG_CONFIG_HOME", dir)
        .env("XDG_RUNTIME_DIR", runtime_dir)
        .output()
        .unwrap()
}

#[test]
fn start_and_reload_refuse_a_blocked_instance_without_touching_config() {
    let dir = TempDir::new().unwrap();
    let config_dir = dir.path().join("systemd/user");
    let runtime_dir = dir.path().join("runtime");
    fs::create_dir_all(&config_dir).unwrap();
    fs::create_dir_all(&runtime_dir).unwrap();
    let config_path = config_dir.join("executor.json");
    let body = r#"{"held": {"dir": "/tmp", "cmd": "sleep 5 --port 49123", "autostart": "block", "enabled": false}}"#;
    fs::write(&config_path, body).unwrap();

    for command in ["start", "reload"] {
        let output = run_executor(dir.path(), &runtime_dir, &[command, "held"]);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_ne!(output.status.code(), Some(0), "{command} should fail");
        assert!(
            stderr.contains("blocked by autostart policy"),
            "{command}: {stderr}"
        );
    }
    // The refusal writes nothing: policy and enabled stay as they were.
    assert_eq!(fs::read_to_string(&config_path).unwrap(), body);

    let output = run_executor(dir.path(), &runtime_dir, &["status", "held"]);
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(
        output.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(stdout.contains("autostart: block"), "{stdout}");

    let output = run_executor(dir.path(), &runtime_dir, &["autostart", "held", "manual"]);
    assert_eq!(
        output.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let saved = fs::read_to_string(&config_path).unwrap();
    assert!(saved.contains(r#""autostart": "manual""#), "{saved}");
    // Changing the policy never flips the current state.
    assert!(saved.contains(r#""enabled": false"#), "{saved}");
}

#[test]
fn list_columns_stay_stable_with_autostart() {
    let dir = TempDir::new().unwrap();
    let config_dir = dir.path().join("systemd/user");
    let runtime_dir = dir.path().join("runtime");
    fs::create_dir_all(&config_dir).unwrap();
    fs::create_dir_all(&runtime_dir).unwrap();
    fs::write(
        config_dir.join("executor.json"),
        r#"{"app": {"dir": "/tmp/app", "cmd": "echo hi", "autostart": "manual"}}"#,
    )
    .unwrap();
    let output = run_executor(dir.path(), &runtime_dir, &["list"]);
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(
        output.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let line = stdout.lines().next().unwrap();
    assert_eq!(line.split('\t').count(), 4, "{line}");
    assert!(line.starts_with("app\tmanaged\t/tmp/app\t"), "{line}");
}

#[test]
fn log_tags_read_each_line_once() {
    use executor::cli::log_tags;
    assert_eq!(log_tags("base", "app"), vec!["executor/app"]);
    assert_eq!(log_tags("web", "app"), vec!["executor/app/web"]);
    assert_eq!(log_tags("api", "app"), vec!["executor/app/api"]);
    // dev-stack mirrors the sub-tags into the base tag, so `--all` must not list them again.
    assert_eq!(log_tags("all", "app"), vec!["executor/app"]);
}
