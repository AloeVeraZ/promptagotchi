//! Updates from GitHub Releases.
//!
//! The `updates` branch of github.com/AloeVeraZ/promptagotchi holds a `latest.json` (written by
//! scripts/build-mac.sh, published by scripts/release.sh) that names the newest version and a
//! signed `Promptagotchi.app.tar.gz`. The app checks that file when it starts (and every few hours
//! after), and the Update button in the top right of the app window lights up when there's a
//! newer version. Clicking it downloads the bundle, checks its signature against the public key
//! in tauri.conf.json (so only builds signed with the release key install), swaps the app in
//! place and reopens it.
//!
//! The check is the only network request Promptagotchi makes, and it sends nothing about you or
//! your sessions: it's a plain download of that one small JSON file from GitHub.
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

/// What the Update button shows. `phase` is one of:
/// idle · checking · current · available · downloading · installing · restarting · error
#[derive(Default)]
pub struct UpdateState {
    state: Mutex<Value>,
    pending: Mutex<Option<Update>>,
}

impl UpdateState {
    pub fn snapshot(&self) -> Value {
        let v = self.state.lock().unwrap().clone();
        if v.is_null() { json!({ "phase": "idle" }) } else { v }
    }
}

fn state(app: &AppHandle) -> &UpdateState {
    app.state::<UpdateState>().inner()
}

fn set(app: &AppHandle, v: Value) {
    let mut v = v;
    v["current"] = json!(app.package_info().version.to_string());
    v["canInstall"] = json!(!cfg!(debug_assertions));
    *state(app).state.lock().unwrap() = v.clone();
    let _ = app.emit_to("app", "update:state", v);
}

fn busy(app: &AppHandle) -> bool {
    let phase = state(app).snapshot()["phase"].as_str().unwrap_or("").to_string();
    matches!(phase.as_str(), "checking" | "downloading" | "installing" | "restarting")
}

/// Look for a newer release. `quiet` checks (at startup and on the timer) don't flash
/// "checking…" or show errors on the button; a click does.
pub fn check(app: &AppHandle, quiet: bool) {
    if busy(app) {
        return;
    }
    if !quiet {
        set(app, json!({ "phase": "checking" }));
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = match app.updater() {
            Ok(u) => u.check().await,
            Err(e) => Err(e),
        };
        match result {
            Ok(Some(update)) => {
                let v = json!({ "phase": "available", "version": update.version, "notes": update.body, "checkedAt": crate::util::now_ms() });
                *state(&app).pending.lock().unwrap() = Some(update);
                set(&app, v);
            }
            Ok(None) => {
                *state(&app).pending.lock().unwrap() = None;
                set(&app, json!({ "phase": "current", "checkedAt": crate::util::now_ms() }));
            }
            Err(e) => {
                let msg = e.to_string();
                eprintln!("[promptagotchi] update check failed: {msg}");
                // A quiet check that fails leaves the button as it was (no nagging when offline).
                if !quiet || state(&app).snapshot()["phase"] == "checking" {
                    set(&app, json!({ "phase": "error", "error": crate::util::clip(&msg, 140) }));
                }
            }
        }
    });
}

/// Download, verify and install the pending update, then reopen the app.
pub fn install(app: &AppHandle) {
    if busy(app) {
        return;
    }
    let Some(update) = state(app).pending.lock().unwrap().clone() else {
        check(app, false);
        return;
    };
    if cfg!(debug_assertions) {
        set(app, json!({ "phase": "available", "version": update.version, "note": "Updates install from the packaged app, not a dev build." }));
        return;
    }
    let version = update.version.clone();
    set(app, json!({ "phase": "downloading", "version": version, "progress": 0 }));
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut got: usize = 0;
        let mut last_pct: i64 = -1;
        let app2 = app.clone();
        let v2 = version.clone();
        let result = update
            .download_and_install(
                move |chunk, total| {
                    got += chunk;
                    if let Some(total) = total.filter(|t| *t > 0) {
                        let pct = ((got as f64 / total as f64) * 100.0).round() as i64;
                        if pct != last_pct {
                            last_pct = pct;
                            set(&app2, json!({ "phase": "downloading", "version": v2, "progress": pct.min(100) }));
                        }
                    }
                },
                {
                    let app3 = app.clone();
                    let v3 = version.clone();
                    move || set(&app3, json!({ "phase": "installing", "version": v3 }))
                },
            )
            .await;
        match result {
            Ok(()) => {
                set(&app, json!({ "phase": "restarting", "version": version }));
                std::thread::sleep(Duration::from_millis(400));
                relaunch(&app);
            }
            Err(e) => {
                eprintln!("[promptagotchi] update failed: {e}");
                set(&app, json!({ "phase": "error", "version": version, "error": crate::util::clip(&e.to_string(), 140) }));
            }
        }
    });
}

/// Reopen the freshly installed app. A helper waits for this process to be gone first, so the
/// single-instance check in the new one doesn't hand off to us on our way out.
fn relaunch(app: &AppHandle) {
    let bundle = std::env::current_exe().ok().and_then(|exe| {
        exe.ancestors().find(|p| p.extension().map(|e| e == "app").unwrap_or(false)).map(|p| p.to_path_buf())
    });
    match bundle {
        Some(b) => {
            let pid = std::process::id();
            let script = format!(
                "while kill -0 {pid} 2>/dev/null; do sleep 0.2; done; sleep 0.3; open \"$1\""
            );
            let _ = std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg(script)
                .arg("sh")
                .arg(&b)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn();
            app.exit(0);
        }
        None => app.restart(),
    }
}

/// Check a few seconds after launch, then every 6 hours.
pub fn spawn_checker(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(4));
        loop {
            check(&app, true);
            std::thread::sleep(Duration::from_secs(6 * 3600));
        }
    });
}
