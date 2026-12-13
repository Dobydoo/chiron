// Chiron desktop shell (Tauri 2).
//
// First run shows a mode picker (desktop/ui): client mode points the
// webview at the user's own Chiron server; full local mode starts the
// bundled Python backend as a sidecar on 127.0.0.1 with its data in the
// user's app-data folder, then points the webview at it. Auth and the
// first-run wizard are the backend's own, identical to the server package.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};

const LOCAL_PORT: u16 = 8765;
const REPLICA_PORT: u16 = 8766;

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
struct Config {
    mode: Option<String>,
    server: Option<String>,
    username: Option<String>,
}

struct Backend(Mutex<Option<Child>>);

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("config.json"))
}

#[tauri::command]
fn saved_mode(app: AppHandle) -> Option<Config> {
    let path = config_path(&app).ok()?;
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn save_config(app: &AppHandle, cfg: &Config) -> Result<(), String> {
    let path = config_path(app)?;
    fs::write(path, serde_json::to_string_pretty(cfg).unwrap()).map_err(|e| e.to_string())
}

fn navigate(app: &AppHandle, url: &str) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("main window missing")?;
    let parsed: tauri::Url = url.parse().map_err(|_| format!("invalid address: {url}"))?;
    window.navigate(parsed).map_err(|e| e.to_string())
}

fn python_candidates() -> Vec<&'static str> {
    if cfg!(windows) {
        vec!["python", "py", "python3.13", "python3.12", "python3.11", "python3"]
    } else {
        vec!["python3.13", "python3.12", "python3.11", "python3", "python"]
    }
}

fn find_python() -> Result<String, String> {
    for cand in python_candidates() {
        let ok = Command::new(cand)
            .args(["-c", "import sys; sys.exit(0 if (3, 11) <= sys.version_info < (3, 15) else 1)"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if ok {
            return Ok(cand.to_string());
        }
    }
    Err("Python 3.11 or newer is required for full local mode. Install it, or use client mode with your own server.".into())
}

fn venv_python(venv: &Path) -> PathBuf {
    if cfg!(windows) {
        venv.join("Scripts").join("python.exe")
    } else {
        venv.join("bin").join("python")
    }
}

fn run_checked(cmd: &mut Command, what: &str) -> Result<(), String> {
    let status = cmd.status().map_err(|e| format!("{what}: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("{what} failed with status {status}"))
    }
}

/// Ensure auth is on before the backend starts, same contract as
/// tools/start.sh in the server package.
fn force_auth_on(home: &Path) -> Result<(), String> {
    let settings = home.join("data").join("user").join("settings");
    fs::create_dir_all(&settings).map_err(|e| e.to_string())?;
    let file = settings.join("auth.json");
    let mut data: serde_json::Value = fs::read_to_string(&file)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    data["enabled"] = serde_json::json!(true);
    if data.get("version").is_none() {
        data["version"] = serde_json::json!(1);
    }
    let mut f = fs::File::create(&file).map_err(|e| e.to_string())?;
    f.write_all(serde_json::to_string_pretty(&data).unwrap().as_bytes())
        .map_err(|e| e.to_string())
}

fn start_backend(app: &AppHandle, slot: &Mutex<Option<Child>>, home_name: &str, port: u16, replica: bool) -> Result<(), String> {
    if slot.lock().unwrap().is_some() {
        return Ok(());
    }
    let bundled = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("resources");
    // Arch package layout installs resources under /usr/lib/chiron.
    let resources = if bundled.join("backend").is_dir() {
        bundled
    } else {
        PathBuf::from("/usr/lib/chiron/resources")
    };
    let backend = resources.join("backend");
    if !backend.join("chiron").is_dir() {
        return Err("Bundled backend is missing from this install.".into());
    }
    let base_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let data_dir = if home_name.is_empty() { base_dir.clone() } else { base_dir.join(home_name) };
    fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&data_dir, fs::Permissions::from_mode(0o700));
    }

    let venv = base_dir.join("venv");
    let py = venv_python(&venv);
    if !py.exists() {
        let system_py = find_python()?;
        run_checked(
            Command::new(&system_py).args(["-m", "venv"]).arg(&venv),
            "creating the Python environment",
        )?;
        run_checked(
            Command::new(&py).args(["-m", "pip", "install", "--upgrade", "pip", "-q"]),
            "upgrading pip",
        )?;
        run_checked(
            Command::new(&py)
                .args(["-m", "pip", "install", "-q", "-r"])
                .arg(backend.join("requirements").join("full.txt")),
            "installing Chiron dependencies",
        )?;
        run_checked(
            Command::new(&py)
                .args(["-m", "pip", "install", "-q", "-e"])
                .arg(&backend)
                .arg("--no-deps"),
            "installing the Chiron backend",
        )?;
    }

    force_auth_on(&data_dir)?;
    let child = Command::new(&py)
        .args(["-m", "chiron", "serve", "--host", "127.0.0.1", "--port"])
        .arg(port.to_string())
        .current_dir(&backend)
        .env("CHIRON_HOME", &data_dir)
        .env("CHIRON_DESKTOP_REPLICA", if replica { "1" } else { "0" })
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("starting the Chiron backend: {e}"))?;
    *slot.lock().unwrap() = Some(child);

    let deadline = Instant::now() + Duration::from_secs(120);
    while Instant::now() < deadline {
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(400));
    }
    Err("The local Chiron backend did not start in time.".into())
}

fn start_local_backend(app: &AppHandle, slot: &Mutex<Option<Child>>) -> Result<(), String> {
    start_backend(app, slot, "", LOCAL_PORT, false)
}

/// POST JSON to the local replica backend (plain HTTP on loopback only).
fn replica_connect(server: &str, username: &str, password: &str) -> Result<(), String> {
    use std::io::{Read, Write};
    let body = serde_json::json!({"server": server, "username": username, "password": password}).to_string();
    let mut stream = TcpStream::connect(("127.0.0.1", REPLICA_PORT))
        .map_err(|e| format!("local replica is not running: {e}"))?;
    stream.set_read_timeout(Some(Duration::from_secs(180))).ok();
    let req = format!(
        "POST /api/chiron/sync/connect HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(), body
    );
    stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let mut resp = String::new();
    stream.read_to_string(&mut resp).map_err(|e| e.to_string())?;
    if resp.starts_with("HTTP/1.1 200") || resp.starts_with("HTTP/1.0 200") {
        Ok(())
    } else if resp.contains("401") {
        Err("Server rejected those credentials.".into())
    } else {
        Err("Could not pair with the server. Check the address and that the server is updated.".into())
    }
}

#[tauri::command]
async fn choose_mode(
    app: AppHandle,
    state: State<'_, Backend>,
    mode: String,
    server: Option<String>,
    username: Option<String>,
    password: Option<String>,
) -> Result<(), String> {
    match mode.as_str() {
        "client" => {
            // Connect mode runs the bundled backend as an offline replica
            // of the server account: the webview always talks to the local
            // replica, which syncs with the server when it is reachable
            // and keeps working (notes, tasks, practice, library) when
            // the server is down.
            let raw = server.clone().ok_or("server address is required")?;
            let url = if raw.starts_with("http://") || raw.starts_with("https://") {
                raw
            } else {
                format!("https://{raw}")
            };
            let app2 = app.clone();
            let (tx, rx) = std::sync::mpsc::channel();
            let slot = Mutex::new(state.0.lock().unwrap().take());
            std::thread::spawn(move || {
                let result = start_backend(&app2, &slot, "offline-replica", REPLICA_PORT, true);
                let child = slot.lock().unwrap().take();
                let _ = tx.send((result, child));
            });
            let (result, child) = rx.recv().map_err(|e| e.to_string())?;
            *state.0.lock().unwrap() = child;
            result?;
            if let (Some(user), Some(pass)) = (username.clone(), password.clone()) {
                if !user.is_empty() && !pass.is_empty() {
                    replica_connect(&url, &user, &pass)?;
                }
            }
            save_config(&app, &Config {
                mode: Some(mode), server: Some(url), username: username.clone(),
            })?;
            navigate(&app, &format!("http://127.0.0.1:{REPLICA_PORT}"))
        }
        "local" => {
            let app2 = app.clone();
            // Venv creation and pip install block; keep them off the UI thread
            // by running the whole start on a blocking thread via a channel.
            let (tx, rx) = std::sync::mpsc::channel();
            let slot = Mutex::new(state.0.lock().unwrap().take());
            std::thread::spawn(move || {
                let result = start_local_backend(&app2, &slot);
                let child = slot.lock().unwrap().take();
                let _ = tx.send((result, child));
            });
            let (result, child) = rx.recv().map_err(|e| e.to_string())?;
            *state.0.lock().unwrap() = child;
            result?;
            save_config(&app, &Config { mode: Some(mode), server: None, username: None })?;
            navigate(&app, &format!("http://127.0.0.1:{LOCAL_PORT}"))
        }
        _ => Err(format!("unknown mode: {mode}")),
    }
}

fn main() {
    tauri::Builder::default()
        .manage(Backend(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![saved_mode, choose_mode])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if let Some(state) = window.app_handle().try_state::<Backend>() {
                    if let Some(mut child) = state.0.lock().unwrap().take() {
                        let _ = child.kill();
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Chiron desktop");
}
