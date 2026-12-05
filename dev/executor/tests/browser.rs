use executor::NormalizedConfig;
use executor::browser::{
    BrowserTarget, DesiredWindow, child_display_env, launch_args, outputs_by_priority,
    placement_rules, placement_script, plan_windows, spec_hash, tab_changes, url_host,
};
use executor::config::read_config;
use std::fs;
use tempfile::TempDir;

static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn config_from(body: &str) -> Result<NormalizedConfig, String> {
    let dir = TempDir::new().unwrap();
    unsafe {
        std::env::set_var("XDG_CONFIG_HOME", dir.path().join("config"));
        std::env::set_var("XDG_RUNTIME_DIR", dir.path().join("runtime"));
    }
    let path = executor::paths::config_file();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::create_dir_all(dir.path().join("runtime")).unwrap();
    fs::write(path, body).unwrap();
    read_config(true)
        .await
        .map(|c| c.unwrap())
        .map_err(|e| e.message)
}

const SAMPLE: &str = r#"{
  "$browser": {
    "maximize": true,
    "windows": {
      "9201": {"screen": 1},
      "9202": {"screen": 2, "default": true}
    }
  },
  "dashboard": {"dir": "/tmp", "cmd": "dev-stack --web-port 45110", "browser": {"cdp": 9201}},
  "jegap": {"dir": "/tmp", "cmd": "dev-stack --web-port 45201"},
  "blog": {"dir": "/tmp", "cmd": "bun run dev --port 45200", "browser-cdp": "9202"},
  "hidden": {"dir": "/tmp", "cmd": "bun run dev --port 45300", "browser": false},
  "off": {"dir": "/tmp", "cmd": "bun run dev --port 45301", "enabled": false},
  "worker": {"dir": "/tmp", "cmd": "node worker.js"}
}"#;

#[tokio::test]
async fn reserved_keys_are_not_instances_and_browser_keys_are_not_env() {
    let _g = LOCK.lock().await;
    let config = config_from(SAMPLE).await.unwrap();
    assert!(!config.has_instance("$browser"));
    let dashboard = config.get_instance("dashboard").unwrap();
    assert_eq!(dashboard.browser, BrowserTarget::Cdp(9201));
    assert!(dashboard.env.is_empty(), "{:?}", dashboard.env);
    let blog = config.get_instance("blog").unwrap();
    assert_eq!(blog.browser, BrowserTarget::Cdp(9202));
    assert!(blog.env.is_empty());
    assert_eq!(
        config.get_instance("hidden").unwrap().browser,
        BrowserTarget::Off
    );
    assert_eq!(
        config.get_instance("jegap").unwrap().browser,
        BrowserTarget::Default
    );
}

#[tokio::test]
async fn plan_puts_dashboard_on_9201_and_the_rest_on_the_default() {
    let _g = LOCK.lock().await;
    let config = config_from(SAMPLE).await.unwrap();
    let windows = plan_windows(&config);
    assert_eq!(
        windows,
        vec![
            DesiredWindow {
                port: 9201,
                screen: Some(1),
                maximize: true,
                width: 1440,
                height: 900,
                urls: vec!["http://dashboard.localhost".into()],
                autostart: Default::default(),
            },
            DesiredWindow {
                port: 9202,
                screen: Some(2),
                maximize: true,
                width: 1440,
                height: 900,
                urls: vec![
                    "http://blog.localhost".into(),
                    "http://jegap.localhost".into()
                ],
                autostart: Default::default(),
            },
        ]
    );
}

#[tokio::test]
async fn per_window_maximize_overrides_the_global_default() {
    let _g = LOCK.lock().await;
    let config = config_from(
        r#"{"$browser": {"maximize": true, "windows": {"9201": {"maximize": false, "width": 800, "height": 600}}}}"#,
    )
    .await
    .unwrap();
    let w = &plan_windows(&config)[0];
    assert!(!w.maximize);
    let args = launch_args(w);
    assert!(args.contains(&"--window-size=800,600".to_string()));
    assert!(!args.contains(&"--start-maximized".to_string()));
}

#[tokio::test]
async fn window_autostart_parses_and_boot_skips_manual_and_block() {
    use executor::browser::plan_windows_at;
    use executor::config::Autostart;
    let _g = LOCK.lock().await;
    let config = config_from(
        r#"{"$browser": {"windows": {"9201": {"autostart": "manual"}, "9202": {"autostart": "block"}, "9203": {"autostart": "auto"}, "9204": {}}}}"#,
    )
    .await
    .unwrap();
    assert_eq!(
        config.browser.windows[&9201].autostart,
        Some(Autostart::Manual)
    );
    assert_eq!(
        config.browser.windows[&9202].autostart,
        Some(Autostart::Block)
    );
    assert_eq!(config.browser.windows[&9204].autostart, None);
    let ports = |boot| {
        plan_windows_at(&config, boot)
            .into_iter()
            .map(|w| w.port)
            .collect::<Vec<_>>()
    };
    // Outside boot every window is wanted; at boot only auto (explicit or absent) launches.
    assert_eq!(ports(false), vec![9201, 9202, 9203, 9204]);
    assert_eq!(ports(true), vec![9203, 9204]);

    let err = config_from(r#"{"$browser": {"windows": {"9201": {"autostart": "never"}}}}"#)
        .await
        .unwrap_err();
    assert!(
        err.contains("autostart must be auto, manual or block"),
        "{err}"
    );
}

#[tokio::test]
async fn set_window_autostart_writes_only_the_policy() {
    use executor::config::{Autostart, ConfigMutator, write_config};
    let _g = LOCK.lock().await;
    // config_from would drop its TempDir before the write, so set the config up here.
    let dir = TempDir::new().unwrap();
    unsafe {
        std::env::set_var("XDG_CONFIG_HOME", dir.path().join("config"));
        std::env::set_var("XDG_RUNTIME_DIR", dir.path().join("runtime"));
    }
    let path = executor::paths::config_file();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::create_dir_all(dir.path().join("runtime")).unwrap();
    fs::write(
        &path,
        r#"{"$browser": {"maximize": true, "windows": {"9201": {"screen": 1}}}}"#,
    )
    .unwrap();
    write_config(|m: &mut ConfigMutator| m.set_window_autostart(9201, Autostart::Block))
        .await
        .unwrap();
    let saved: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(executor::paths::config_file()).unwrap()).unwrap();
    let window = &saved["$browser"]["windows"]["9201"];
    assert_eq!(window["autostart"], "block");
    // Only the policy is added; the window's other settings survive.
    assert_eq!(window["screen"], 1);
    assert_eq!(saved["$browser"]["maximize"], true);
}

#[tokio::test]
async fn no_browser_section_means_no_windows() {
    let _g = LOCK.lock().await;
    let config = config_from(r#"{"a": {"dir": "/tmp", "cmd": "x --port 1"}}"#)
        .await
        .unwrap();
    assert!(plan_windows(&config).is_empty());
}

#[tokio::test]
async fn invalid_browser_settings_are_rejected() {
    let _g = LOCK.lock().await;
    for body in [
        r#"{"$browser": []}"#,
        r#"{"$browser": {"windows": {"abc": {}}}}"#,
        r#"{"$browser": {"windows": {"9201": {"screen": 0}}}}"#,
        r#"{"$browser": {"windows": {"9201": {"default": true}, "9202": {"default": true}}}}"#,
        r#"{"a": {"dir": "/tmp", "cmd": "x", "browser": "yes"}}"#,
    ] {
        assert!(config_from(body).await.is_err(), "{body}");
    }
}

#[tokio::test]
async fn tab_urls_do_not_change_the_launch_spec() {
    let _g = LOCK.lock().await;
    let config = config_from(SAMPLE).await.unwrap();
    let mut w = plan_windows(&config).remove(1);
    let before = spec_hash(&w);
    w.urls.push("http://new.localhost".into());
    assert_eq!(spec_hash(&w), before);
    w.maximize = false;
    assert_ne!(spec_hash(&w), before);
}

#[test]
fn outputs_resolve_by_priority_and_feed_placement() {
    let kscreen: serde_json::Value = serde_json::from_str(
        r#"{"outputs": [
            {"name": "DP-3", "priority": 1, "enabled": true},
            {"name": "HDMI-A-1", "priority": 2, "enabled": true},
            {"name": "DP-1", "priority": 3, "enabled": false}
        ]}"#,
    )
    .unwrap();
    let outputs = outputs_by_priority(&kscreen);
    assert_eq!(outputs.len(), 2);
    let windows = vec![
        DesiredWindow {
            port: 9201,
            screen: Some(1),
            maximize: true,
            width: 1,
            height: 1,
            urls: vec![],
            autostart: Default::default(),
        },
        DesiredWindow {
            port: 9202,
            screen: Some(3),
            maximize: false,
            width: 1,
            height: 1,
            urls: vec![],
            autostart: Default::default(),
        },
    ];
    let rules = placement_rules(&windows, &outputs);
    assert_eq!(rules["cdp-9201"].output.as_deref(), Some("DP-3"));
    assert_eq!(rules["cdp-9202"].output, None);
    let script = placement_script(&rules);
    assert!(script.contains(r#""cdp-9201":{"output":"DP-3","maximize":true}"#));
    assert!(script.contains("workspace.windowAdded.connect(place)"));
}

#[test]
fn hosts_ignore_path_port_and_case() {
    assert_eq!(
        url_host("http://Jegap.localhost/a?b").as_deref(),
        Some("jegap.localhost")
    );
    assert_eq!(
        url_host("http://u@x.localhost:8080").as_deref(),
        Some("x.localhost")
    );
    assert_eq!(url_host("about:blank"), None);
}

fn tabs(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect()
}

#[test]
fn tabs_open_missing_and_close_only_what_was_dropped() {
    let current = tabs(&[
        ("1", "http://a.localhost/page"),
        ("2", "http://b.localhost/"),
        ("3", "http://c.localhost/"),
        ("4", "https://example.invalid/"),
    ]);
    let wanted = vec![
        "http://a.localhost".to_string(),
        "http://d.localhost".to_string(),
    ];
    let previous = vec![
        "http://a.localhost".to_string(),
        "http://b.localhost".to_string(),
    ];
    let changes = tab_changes(&current, &wanted, &previous);
    assert_eq!(changes.open, vec!["http://d.localhost".to_string()]);
    // b was ours and is gone; c was opened by the user and stays.
    assert_eq!(changes.close, vec!["2".to_string()]);
}

#[test]
fn the_last_tab_is_never_closed() {
    let current = tabs(&[("1", "http://a.localhost/")]);
    let changes = tab_changes(&current, &[], &["http://a.localhost".to_string()]);
    assert!(changes.open.is_empty());
    assert!(changes.close.is_empty());
}

#[test]
fn kscreen_child_takes_the_session_display_the_service_lacks() {
    let shown = "HOME=/home/u\nWAYLAND_DISPLAY=wayland-0\nDISPLAY=:1\nXAUTHORITY=\n";
    // Service started before login: no display of its own, so the session's is passed.
    let env = child_display_env(shown, |_| None).expect("session has a display");
    assert_eq!(
        env,
        vec![
            ("WAYLAND_DISPLAY".to_string(), "wayland-0".to_string()),
            ("DISPLAY".to_string(), ":1".to_string()),
        ]
    );
    // Own variables win; nothing is overridden.
    let own = |key: &str| (key == "WAYLAND_DISPLAY").then(|| "wayland-1".to_string());
    assert_eq!(
        child_display_env(shown, own).unwrap(),
        vec![("DISPLAY".to_string(), ":1".to_string())]
    );
    // No display anywhere (logged out): skip kscreen-doctor instead of letting it abort.
    assert_eq!(child_display_env("HOME=/home/u\n", |_| None), None);
}
