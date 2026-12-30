//! Supervise one local Speaches-compatible server. Only a Child we spawned is ours to stop.
use serde::{Deserialize, Serialize};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Mutex, MutexGuard},
    time::Duration,
};
use tauri::Manager;
use tauri_plugin_http::reqwest::{redirect::Policy, Client, StatusCode};
use tokio::time::{sleep, Instant};

const DEFAULT_PORT: u16 = 8178;
const DEFAULT_ASR_MODEL: &str = "Qwen3-ASR-1.7B-Q8_0.gguf";
const DEFAULT_IDLE_UNLOAD_SECONDS: &str = "3600";
const DEFAULT_PRELOAD_ON_STARTUP: &str = "1";
const START_TIMEOUT: Duration = Duration::from_secs(25);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);

fn resolve_default_model_env(explicit: Option<&str>, env_override: Option<&str>) -> String {
    explicit
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| env_override.map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or(DEFAULT_ASR_MODEL)
        .to_string()
}

fn resolve_idle_unload_env(env_override: Option<&str>) -> String {
    env_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_IDLE_UNLOAD_SECONDS)
        .to_string()
}

fn resolve_preload_env(env_override: Option<&str>) -> String {
    env_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_PRELOAD_ON_STARTUP)
        .to_string()
}

fn local_port(base_url: Option<&str>) -> Result<u16, String> {
    let Some(raw) = base_url.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(env::var("ASR_PORT")
            .ok()
            .and_then(|s| s.parse().ok())
            .filter(|v| *v > 0)
            .unwrap_or(DEFAULT_PORT));
    };
    let url = tauri::Url::parse(raw).map_err(|_| "Invalid Speaches URL")?;
    if url.scheme() != "http"
        || !matches!(url.host_str(), Some("127.0.0.1" | "localhost"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port() == Some(0)
    {
        return Err("ASR management requires a loopback HTTP URL".into());
    }
    Ok(url.port_or_known_default().unwrap_or(DEFAULT_PORT))
}

fn endpoint(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

fn client() -> Result<Client, String> {
    Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        // Windows retries a refused SYN on loopback for ~2s. Bound connection
        // establishment separately so an idle port differs from a slow /health.
        .connect_timeout(Duration::from_millis(800))
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct HealthCapabilities {
    live_ws: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Health {
    loaded_model: Option<String>,
    device: Option<String>,
    idle_seconds: Option<f64>,
    idle_unload_seconds: Option<u64>,
    available_models: Vec<String>,
    capabilities: HealthCapabilities,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsrStatus {
    state: &'static str,
    managed: bool,
    base_url: String,
    loaded_model: Option<String>,
    device: Option<String>,
    idle_seconds: Option<f64>,
    idle_unload_seconds: Option<u64>,
    available_models: Vec<String>,
    live_ws_supported: bool,
    last_error: Option<String>,
    pid: Option<u32>,
}

// Only a connection failure means the port may be free. Never spawn over a busy server
// returning an HTTP error, timing out during inference, or serving a different protocol.
async fn probe(client: &Client, port: u16) -> Result<Option<Health>, String> {
    let response = match client
        .get(format!("{}/health", endpoint(port)))
        .send()
        .await
    {
        Ok(response) => response,
        Err(e) if e.is_connect() => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    if response.status() != StatusCode::OK {
        return Err(format!("ASR /health returned {}", response.status()));
    }
    let body = response.bytes().await.map_err(|e| e.to_string())?;
    serde_json::from_slice(&body)
        .map(Some)
        .map_err(|e| format!("Invalid ASR health response: {e}"))
}

#[cfg(windows)]
mod job {
    use std::{
        io,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::Child,
    };
    use windows_sys::Win32::System::JobObjects::*;

    pub struct Job(OwnedHandle);

    impl Job {
        pub fn new(stop_on_exit: bool) -> io::Result<Self> {
            // The unnamed handle is non-inheritable. Process exit closes it even after a crash.
            let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            let job = Self(unsafe { OwnedHandle::from_raw_handle(handle) });
            job.set_stop_on_exit(stop_on_exit)?;
            Ok(job)
        }

        pub fn set_stop_on_exit(&self, enabled: bool) -> io::Result<()> {
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            if enabled {
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            }
            let ok = unsafe {
                SetInformationJobObject(
                    self.0.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    std::ptr::from_ref(&info).cast(),
                    std::mem::size_of_val(&info) as u32,
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        pub fn attach(&self, child: &Child) -> io::Result<()> {
            if unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), child.as_raw_handle()) }
                == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        pub fn terminate(&self) -> io::Result<()> {
            if unsafe { TerminateJobObject(self.0.as_raw_handle(), 0) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
    }
}

struct Managed {
    port: u16,
    child: Child,
    starting: bool,
    #[cfg(windows)]
    job: job::Job,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AsrRuntimePaths {
    python: PathBuf,
    script: PathBuf,
    model_dir: PathBuf,
    log_dir: PathBuf,
}

#[derive(Debug, Clone, Default)]
struct PathHints {
    env_python: Option<PathBuf>,
    env_script: Option<PathBuf>,
    env_model_dir: Option<PathBuf>,
    env_log_dir: Option<PathBuf>,
    env_data_dir: Option<PathBuf>,
    resource_dir: Option<PathBuf>,
    exe_dir: Option<PathBuf>,
    app_local_data_dir: Option<PathBuf>,
    legacy_root: Option<PathBuf>,
}

fn non_empty_env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn normalize_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            if !stripped.starts_with("UNC\\") {
                return PathBuf::from(stripped);
            }
        }
    }
    path
}

fn venv_python_path(root: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        root.join("asr-venv").join("Scripts").join("python.exe")
    }
    #[cfg(not(windows))]
    {
        root.join("asr-venv").join("bin").join("python")
    }
}

fn has_runtime_layout(root: &Path) -> bool {
    root.join("asr-venv").is_dir()
        || root.join("Model").is_dir()
        || root.join("models").is_dir()
        || root.join("data").is_dir()
}

fn first_existing_file(candidates: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    candidates.into_iter().find(|p| p.is_file())
}

fn first_existing_dir(candidates: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    candidates.into_iter().find(|p| p.is_dir())
}

fn resolve_runtime_paths(hints: &PathHints) -> AsrRuntimePaths {
    let exe_dir = hints.exe_dir.as_deref();
    let legacy_root = hints.legacy_root.as_deref();
    let local_data = hints.app_local_data_dir.as_deref();
    let resource_dir = hints.resource_dir.as_deref();

    // Runtime root precedence:
    // 1. <exe_dir> when portable/NSIS install already has asr-venv/Model/data (preserves D:\Whispering!)
    // 2. Legacy D:\Whispering ONLY if it actually exists with runtime layout (preserves dev runs)
    // 3. Portable %LOCALAPPDATA%\<app> (works on C-drive-only machines without D:\)
    // 4. <exe_dir> fallback
    let runtime_root = exe_dir
        .filter(|d| has_runtime_layout(d))
        .or_else(|| legacy_root.filter(|d| d.is_dir() && has_runtime_layout(d)))
        .or(local_data)
        .or(exe_dir)
        .or(legacy_root)
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));

    // server.py precedence:
    // 1. WHISPERING_ASR_SCRIPT env override
    // 2. Bundled Tauri resource_dir/asr_server/server.py (auto-updated with app releases!)
    // 3. <exe_dir>/asr_server/server.py
    // 4. Legacy D:\Whispering\asr_server\server.py
    // 5. <app_local_data_dir>/asr_server/server.py
    let script_candidates: Vec<PathBuf> = [resource_dir, exe_dir, legacy_root, local_data]
        .into_iter()
        .flatten()
        .map(|root| root.join("asr_server").join("server.py"))
        .collect();
    let script = hints
        .env_script
        .clone()
        .or_else(|| first_existing_file(script_candidates.clone()))
        .or_else(|| script_candidates.into_iter().next())
        .unwrap_or_else(|| runtime_root.join("asr_server").join("server.py"));

    let search_roots: Vec<&Path> = [exe_dir, legacy_root, local_data]
        .into_iter()
        .flatten()
        .collect();

    let python = hints
        .env_python
        .clone()
        .or_else(|| {
            first_existing_file(search_roots.iter().map(|root| venv_python_path(root)))
        })
        .unwrap_or_else(|| venv_python_path(&runtime_root));

    let model_dir = hints
        .env_model_dir
        .clone()
        .or_else(|| {
            first_existing_dir(search_roots.iter().flat_map(|root| {
                [root.join("Model"), root.join("models")]
            }))
        })
        .unwrap_or_else(|| runtime_root.join("Model"));

    let log_dir = hints
        .env_log_dir
        .clone()
        .or_else(|| hints.env_data_dir.clone())
        .unwrap_or_else(|| runtime_root.join("data"));

    AsrRuntimePaths {
        python: normalize_path(python),
        script: normalize_path(script),
        model_dir: normalize_path(model_dir),
        log_dir: normalize_path(log_dir),
    }
}

fn gather_path_hints(app: &tauri::AppHandle) -> PathHints {
    let exe_dir = env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .map(normalize_path);
    let resource_dir = app.path().resource_dir().ok().map(normalize_path);
    let app_local_data_dir = app.path().app_local_data_dir().ok().map(normalize_path);
    #[cfg(windows)]
    let legacy_root = Some(PathBuf::from(r"D:\Whispering"));
    #[cfg(not(windows))]
    let legacy_root = None;

    PathHints {
        env_python: non_empty_env_path("WHISPERING_ASR_PYTHON"),
        env_script: non_empty_env_path("WHISPERING_ASR_SCRIPT"),
        env_model_dir: non_empty_env_path("ASR_MODEL_DIR"),
        env_log_dir: non_empty_env_path("WHISPERING_ASR_LOG_DIR"),
        env_data_dir: non_empty_env_path("WHISPERING_DATA_DIR"),
        resource_dir,
        exe_dir,
        app_local_data_dir,
        legacy_root,
    }
}

impl Managed {
    fn spawn(
        port: u16,
        stop_on_exit: bool,
        paths: &AsrRuntimePaths,
        default_model: Option<&str>,
    ) -> io::Result<Self> {
        for path in [&paths.python, &paths.script] {
            if !path.is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    format!("ASR file not found: {}", path.display()),
                ));
            }
        }
        fs::create_dir_all(&paths.log_dir)?;
        let log = fs::File::create(paths.log_dir.join("asr-server.log"))?;
        let env_model = env::var("ASR_DEFAULT_MODEL").ok();
        let env_idle = env::var("ASR_IDLE_UNLOAD_SECONDS").ok();
        let env_preload = env::var("ASR_PRELOAD_ON_STARTUP").ok();
        let mut cmd = Command::new(&paths.python);
        cmd.arg(&paths.script)
            .stdin(Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log)
            .env("ASR_HOST", "127.0.0.1")
            .env("ASR_PORT", port.to_string())
            .env("ASR_MODEL_DIR", &paths.model_dir)
            .env(
                "ASR_DEFAULT_MODEL",
                resolve_default_model_env(default_model, env_model.as_deref()),
            )
            .env(
                "ASR_IDLE_UNLOAD_SECONDS",
                resolve_idle_unload_env(env_idle.as_deref()),
            )
            .env(
                "ASR_PRELOAD_ON_STARTUP",
                resolve_preload_env(env_preload.as_deref()),
            )
            .env("ASR_DEFAULT_LANGUAGE", "zh")
            .env("ASR_AUDIO_PREPROCESS", "gentle")
            .env("ASR_LANGUAGE_GUARD", "1")
            .env("PYTHONUTF8", "1");
        #[cfg(windows)]
        let job = {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
            cmd.creation_flags(CREATE_NO_WINDOW);
            job::Job::new(stop_on_exit)?
        };
        #[cfg(not(windows))]
        let _ = stop_on_exit;
        let mut child = cmd.spawn()?;
        #[cfg(windows)]
        if let Err(error) = job.attach(&child) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        Ok(Self {
            port,
            child,
            starting: true,
            #[cfg(windows)]
            job,
        })
    }

    fn stop(&mut self) -> io::Result<()> {
        // A venv launcher can have its own python.exe child. Stop the entire owned job.
        #[cfg(windows)]
        self.job.terminate()?;
        #[cfg(not(windows))]
        self.child.kill()?;
        self.child.wait().map(|_| ())
    }
}

struct Supervisor {
    owned: Option<Managed>,
    stop_on_exit: bool,
    exiting: bool,
    last_error: Option<(u16, String)>,
}

// Serialize start/restart operations, but never hold the process lock across a network await.
// In particular, exit can interrupt the readiness wait immediately.
static START: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static SUPERVISOR: Mutex<Supervisor> = Mutex::new(Supervisor {
    owned: None,
    stop_on_exit: true,
    exiting: false,
    last_error: None,
});

fn supervisor() -> MutexGuard<'static, Supervisor> {
    let mut guard = SUPERVISOR.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(process) = guard.owned.as_mut() {
        if let Ok(Some(code)) = process.child.try_wait() {
            guard.last_error = Some((
                process.port,
                format!("ASR exited ({code}). Check asr-server.log."),
            ));
            guard.owned = None;
        }
    }
    guard
}

impl Supervisor {
    fn stop(&mut self) -> Result<(), String> {
        if let Some(process) = self.owned.as_mut() {
            process.stop().map_err(|e| e.to_string())?;
            self.owned = None;
        }
        self.last_error = None;
        Ok(())
    }

    fn status(&mut self, port: u16, result: Result<Option<Health>, String>) -> AsrStatus {
        let owned = self.owned.as_mut().filter(|p| p.port == port);
        let mut error = self
            .last_error
            .as_ref()
            .filter(|(p, _)| *p == port)
            .map(|(_, e)| e.clone());
        let mut health = Health::default();
        let state = match result {
            Ok(Some(value)) => {
                if let Some(p) = self.owned.as_mut().filter(|p| p.port == port) {
                    p.starting = false;
                }
                if error.is_some() {
                    self.last_error = None;
                }
                error = None;
                health = value;
                "running"
            }
            _ if owned.as_ref().is_some_and(|p| p.starting) => "starting",
            Err(e) => {
                error = Some(e);
                "error"
            }
            Ok(None) if error.is_some() => "error",
            Ok(None) if owned.is_some() => {
                error = Some("Managed ASR is not responding".into());
                "error"
            }
            Ok(None) => "stopped",
        };
        let pid = self
            .owned
            .as_ref()
            .filter(|p| p.port == port)
            .map(|p| p.child.id());
        AsrStatus {
            state,
            managed: pid.is_some(),
            base_url: endpoint(port),
            pid,
            last_error: error,
            loaded_model: health.loaded_model,
            device: health.device,
            idle_seconds: health.idle_seconds,
            idle_unload_seconds: health.idle_unload_seconds,
            available_models: health.available_models,
            live_ws_supported: health.capabilities.live_ws,
        }
    }
}

#[tauri::command]
pub async fn asr_get_status(base_url: Option<String>) -> AsrStatus {
    let port = match local_port(base_url.as_deref()) {
        Ok(port) => port,
        Err(e) => return supervisor().status(DEFAULT_PORT, Err(e)),
    };
    let result = match client() {
        Ok(http) => probe(&http, port).await,
        Err(error) => Err(error),
    };
    supervisor().status(port, result)
}

async fn warmup_adopted_server(http: Client, port: u16, default_model: String) {
    let payload = serde_json::json!({ "model": default_model });
    let _ = http
        .post(format!("{}/v1/warmup", endpoint(port)))
        .timeout(Duration::from_secs(2))
        .json(&payload)
        .send()
        .await;
}

async fn start(
    port: u16,
    restart: bool,
    paths: AsrRuntimePaths,
    default_model: Option<String>,
) -> Result<AsrStatus, String> {
    {
        let mut guard = supervisor();
        if guard.exiting {
            return Err("Whispering is exiting".into());
        }
        if restart {
            guard.stop()?;
        }
    }
    let http = client()?;
    if let Some(health) = probe(&http, port).await? {
        if let Some(model) = default_model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            // Best-effort non-blocking warmup for adopted standby/external servers so the
            // client-selected model is aligned in VRAM without blocking startup readiness.
            tokio::spawn(warmup_adopted_server(http, port, model.to_string()));
        }
        return Ok(supervisor().status(port, Ok(Some(health))));
    }
    {
        let mut guard = supervisor();
        if guard.exiting {
            return Err("Whispering is exiting".into());
        }
        if let Some(process) = guard.owned.as_mut() {
            if process.port != port {
                return Err("Restart ASR to change the managed port".into());
            }
            process.starting = true;
        } else {
            guard.owned = Some(
                Managed::spawn(port, guard.stop_on_exit, &paths, default_model.as_deref())
                    .map_err(|e| e.to_string())?,
            );
        }
        guard.last_error = None;
    }
    let deadline = Instant::now() + START_TIMEOUT;
    while Instant::now() < deadline {
        sleep(Duration::from_millis(300)).await;
        {
            let guard = supervisor();
            if guard.exiting || guard.owned.is_none() {
                return Err(guard
                    .last_error
                    .as_ref()
                    .map(|(_, e)| e.clone())
                    .unwrap_or_else(|| "ASR was stopped".into()));
            }
        }
        if let Ok(Some(health)) = probe(&http, port).await {
            return Ok(supervisor().status(port, Ok(Some(health))));
        }
    }
    Err("ASR startup timed out. Check asr-server.log.".into())
}

async fn ensure(
    app: &tauri::AppHandle,
    base_url: Option<String>,
    default_model: Option<String>,
    restart: bool,
) -> Result<AsrStatus, String> {
    let port = local_port(base_url.as_deref())?;
    let paths = resolve_runtime_paths(&gather_path_hints(app));
    let _operation = START.lock().await;
    let result = start(port, restart, paths, default_model).await;
    if let Err(error) = &result {
        let mut guard = supervisor();
        if let Some(p) = guard.owned.as_mut().filter(|p| p.port == port) {
            p.starting = false;
        }
        guard.last_error = Some((port, error.clone()));
    }
    result
}

#[tauri::command]
pub async fn asr_ensure_started(
    app: tauri::AppHandle,
    base_url: Option<String>,
    default_model: Option<String>,
) -> Result<AsrStatus, String> {
    ensure(&app, base_url, default_model, false).await
}

#[tauri::command]
pub async fn asr_restart(
    app: tauri::AppHandle,
    base_url: Option<String>,
    default_model: Option<String>,
) -> Result<AsrStatus, String> {
    ensure(&app, base_url, default_model, true).await
}

#[tauri::command]
pub async fn asr_stop() -> Result<(), String> {
    let _operation = START.lock().await;
    supervisor().stop()
}

#[tauri::command]
pub async fn asr_unload_model(base_url: Option<String>) -> Result<bool, String> {
    #[derive(Deserialize)]
    struct Unload {
        unloaded: bool,
    }
    let port = local_port(base_url.as_deref())?;
    let response = client()?
        .post(format!("{}/v1/unload", endpoint(port)))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.to_string())?;
    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    serde_json::from_slice::<Unload>(&bytes)
        .map(|r| r.unloaded)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn asr_set_stop_on_exit(stop_on_exit: bool) -> Result<(), String> {
    let mut guard = supervisor();
    #[cfg(windows)]
    if let Some(process) = &guard.owned {
        process
            .job
            .set_stop_on_exit(stop_on_exit)
            .map_err(|e| e.to_string())?;
    }
    guard.stop_on_exit = stop_on_exit;
    Ok(())
}

pub fn shutdown() {
    let mut guard = supervisor();
    guard.exiting = true;
    if guard.stop_on_exit {
        if let Err(e) = guard.stop() {
            log::warn!("Stopping local ASR failed: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_local_speaches_ports() {
        assert_eq!(local_port(Some("http://localhost:8178/")), Ok(8178));
        assert_eq!(local_port(Some("http://127.0.0.1:65535/v1")), Ok(65535));
        for url in [
            "not a URL",
            "https://localhost:8178",
            "http://localhost.evil:8178",
            "http://user@localhost:80",
            "http://localhost:0",
            "http://127.0.0.1:65536",
        ] {
            assert!(local_port(Some(url)).is_err(), "{url}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_job_honors_changes_to_stop_on_exit() -> io::Result<()> {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        // A disposable child waits for stdin. Never start the installed ASR or touch its log.
        for stop in [false, true] {
            let job = job::Job::new(!stop)?;
            let mut child = Command::new("cmd.exe")
                .args(["/d", "/q"])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
            job.attach(&child)?;
            job.set_stop_on_exit(stop)?;
            drop(job);
            let deadline = Instant::now() + Duration::from_secs(2);
            while stop && child.try_wait()?.is_none() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            let stopped = child.try_wait()?.is_some();
            if !stopped {
                child.kill()?;
            }
            child.wait()?;
            assert_eq!(stopped, stop);
        }
        Ok(())
    }

    #[tokio::test]
    async fn unused_loopback_port_is_stopped() -> io::Result<()> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        drop(listener);
        let status = asr_get_status(Some(endpoint(port))).await;
        assert_eq!(status.state, "stopped", "{status:?}");
        Ok(())
    }

    #[tokio::test]
    async fn reports_external_model_then_unloads_without_owning_it() -> Result<(), String> {
        use tokio::{
            io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let server = tokio::spawn(async move {
            for (request, body) in [
                (
                    "GET /health HTTP/1.1",
                    r#"{"status":"ok","loaded_model":"test.gguf","available_models":["test.gguf"],"device":"CUDA","idle_seconds":1.25,"idle_unload_seconds":300,"capabilities":{"live_ws":true}}"#,
                ),
                ("POST /v1/unload HTTP/1.1", r#"{"unloaded":true}"#),
                (
                    "GET /health HTTP/1.1",
                    r#"{"status":"ok","loaded_model":null,"device":null,"idle_seconds":null}"#,
                ),
                ("GET /health HTTP/1.1", "invalid json"),
            ] {
                let (socket, _) = listener.accept().await?;
                let mut stream = BufReader::new(socket);
                let mut line = String::new();
                stream.read_line(&mut line).await?;
                assert_eq!(line.trim(), request);
                loop {
                    line.clear();
                    if stream.read_line(&mut line).await? == 0 || line.trim().is_empty() {
                        break;
                    }
                }
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.get_mut().write_all(reply.as_bytes()).await?;
            }
            Ok::<_, io::Error>(())
        });
        let url = Some(format!("http://localhost:{port}"));
        let status = asr_get_status(url.clone()).await;
        assert_eq!(status.state, "running");
        assert!(!status.managed && status.pid.is_none());
        let json = serde_json::to_value(status).map_err(|e| e.to_string())?;
        assert_eq!(json["loadedModel"], "test.gguf");
        assert_eq!(json["idleSeconds"], 1.25);
        assert_eq!(json["idleUnloadSeconds"], 300);
        assert_eq!(json["availableModels"][0], "test.gguf");
        assert_eq!(json["liveWsSupported"], true);
        assert!(asr_unload_model(url.clone()).await?);
        let standby = asr_get_status(url.clone()).await;
        assert_eq!(standby.state, "running");
        assert!(standby.loaded_model.is_none());
        assert_eq!(asr_get_status(url).await.state, "error");
        server
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())
    }

    #[test]
    fn bundled_resource_script_beats_exe_and_legacy_and_env_beats_all() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let res_dir = tmp.path().join("resources");
        let exe_dir = tmp.path().join("exe");
        let legacy_dir = tmp.path().join("legacy");
        let local_data = tmp.path().join("localdata");

        for dir in [&res_dir, &exe_dir, &legacy_dir] {
            let asr_dir = dir.join("asr_server");
            fs::create_dir_all(&asr_dir)?;
            fs::write(asr_dir.join("server.py"), "# stub")?;
        }
        let legacy_py = venv_python_path(&legacy_dir);
        fs::create_dir_all(legacy_py.parent().unwrap())?;
        fs::write(&legacy_py, "")?;
        fs::create_dir_all(legacy_dir.join("Model"))?;
        fs::create_dir_all(legacy_dir.join("data"))?;

        // Bundled resource server.py takes precedence over exe_dir & legacy_dir,
        // while runtime root preserves legacy_dir (e.g. D:\Whispering) when exe_dir has no layout.
        let resolved = resolve_runtime_paths(&PathHints {
            resource_dir: Some(res_dir.clone()),
            exe_dir: Some(exe_dir.clone()),
            legacy_root: Some(legacy_dir.clone()),
            app_local_data_dir: Some(local_data.clone()),
            ..Default::default()
        });
        assert_eq!(resolved.script, res_dir.join("asr_server").join("server.py"));
        assert_eq!(resolved.python, legacy_py);
        assert_eq!(resolved.model_dir, legacy_dir.join("Model"));
        assert_eq!(resolved.log_dir, legacy_dir.join("data"));

        // Explicit WHISPERING_ASR_SCRIPT env override beats bundled resource.
        let custom_script = tmp.path().join("custom_server.py");
        let overridden = resolve_runtime_paths(&PathHints {
            env_script: Some(custom_script.clone()),
            resource_dir: Some(res_dir),
            exe_dir: Some(exe_dir),
            legacy_root: Some(legacy_dir),
            app_local_data_dir: Some(local_data),
            ..Default::default()
        });
        assert_eq!(overridden.script, custom_script);
        Ok(())
    }

    #[test]
    fn exe_dir_portable_layout_beats_legacy_and_non_d_falls_back_to_local_data() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let exe_dir = tmp.path().join("portable");
        let legacy_dir = tmp.path().join("legacy");
        let local_data = tmp.path().join("localdata");

        // Portable exe_dir with its own layout wins over legacy_dir
        let exe_py = venv_python_path(&exe_dir);
        fs::create_dir_all(exe_py.parent().unwrap())?;
        fs::write(&exe_py, "")?;
        fs::create_dir_all(exe_dir.join("asr_server"))?;
        fs::write(exe_dir.join("asr_server").join("server.py"), "# portable")?;
        fs::create_dir_all(exe_dir.join("Model"))?;
        fs::create_dir_all(legacy_dir.join("Model"))?;

        let portable = resolve_runtime_paths(&PathHints {
            exe_dir: Some(exe_dir.clone()),
            legacy_root: Some(legacy_dir),
            app_local_data_dir: Some(local_data.clone()),
            ..Default::default()
        });
        assert_eq!(portable.script, exe_dir.join("asr_server").join("server.py"));
        assert_eq!(portable.python, exe_py);
        assert_eq!(portable.model_dir, exe_dir.join("Model"));
        assert_eq!(portable.log_dir, exe_dir.join("data"));

        // C-drive-only machine where legacy D:\Whispering does NOT exist falls back cleanly to app_local_data_dir
        let empty_exe = tmp.path().join("fresh_nsis_install");
        let missing_legacy = tmp.path().join("missing_d_drive");
        fs::create_dir_all(&empty_exe)?;
        fs::create_dir_all(local_data.join("models"))?;
        let local_py = venv_python_path(&local_data);
        fs::create_dir_all(local_py.parent().unwrap())?;
        fs::write(&local_py, "")?;

        let c_drive = resolve_runtime_paths(&PathHints {
            resource_dir: Some(empty_exe.clone()),
            exe_dir: Some(empty_exe),
            legacy_root: Some(missing_legacy),
            app_local_data_dir: Some(local_data.clone()),
            ..Default::default()
        });
        assert_eq!(c_drive.python, local_py);
        assert_eq!(c_drive.model_dir, local_data.join("models"));
        assert_eq!(c_drive.log_dir, local_data.join("data"));
        Ok(())
    }

    #[test]
    fn spawn_env_defaults_align_client_model_1h_keepalive_and_startup_preload() {
        assert_eq!(
            resolve_default_model_env(Some("  cohere-transcribe-2.0  "), Some("env-model")),
            "cohere-transcribe-2.0"
        );
        assert_eq!(
            resolve_default_model_env(Some("   "), Some("env-model.gguf")),
            "env-model.gguf"
        );
        assert_eq!(
            resolve_default_model_env(None, None),
            "Qwen3-ASR-1.7B-Q8_0.gguf"
        );
        assert_eq!(resolve_idle_unload_env(None), "3600");
        assert_eq!(resolve_idle_unload_env(Some("900")), "900");
        assert_eq!(resolve_preload_env(None), "1");
        assert_eq!(resolve_preload_env(Some("0")), "0");
    }

    #[tokio::test]
    async fn adopted_running_server_triggers_best_effort_warmup_for_selected_model(
    ) -> Result<(), String> {
        use tokio::{
            io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let server = tokio::spawn(async move {
            // 1) GET /health (standby server)
            let (socket, _) = listener.accept().await?;
            let mut stream = BufReader::new(socket);
            let mut line = String::new();
            stream.read_line(&mut line).await?;
            assert_eq!(line.trim(), "GET /health HTTP/1.1");
            loop {
                line.clear();
                if stream.read_line(&mut line).await? == 0 || line.trim().is_empty() {
                    break;
                }
            }
            let health_body = r#"{"status":"ok","loaded_model":null,"idle_unload_seconds":3600}"#;
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                health_body.len(),
                health_body
            );
            stream.get_mut().write_all(reply.as_bytes()).await?;

            // 2) Best-effort POST /v1/warmup with client's selected default_model
            let (socket2, _) = listener.accept().await?;
            let mut stream2 = BufReader::new(socket2);
            let mut req_line = String::new();
            stream2.read_line(&mut req_line).await?;
            assert_eq!(req_line.trim(), "POST /v1/warmup HTTP/1.1");
            let mut content_len = 0usize;
            loop {
                let mut hdr = String::new();
                if stream2.read_line(&mut hdr).await? == 0 || hdr.trim().is_empty() {
                    break;
                }
                if let Some((k, v)) = hdr.split_once(':') {
                    if k.eq_ignore_ascii_case("content-length") {
                        content_len = v.trim().parse().unwrap_or(0);
                    }
                }
            }
            let mut body_buf = vec![0u8; content_len];
            stream2.read_exact(&mut body_buf).await?;
            let parsed: serde_json::Value = serde_json::from_slice(&body_buf).unwrap();
            assert_eq!(parsed["model"], "cohere-transcribe-2.0");
            let ok = r#"{"status":"loading"}"#;
            let reply2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                ok.len(),
                ok
            );
            stream2.get_mut().write_all(reply2.as_bytes()).await?;
            Ok::<_, io::Error>(())
        });

        let dummy_paths = AsrRuntimePaths {
            python: PathBuf::from("nonexistent"),
            script: PathBuf::from("nonexistent"),
            model_dir: PathBuf::from("nonexistent"),
            log_dir: PathBuf::from("nonexistent"),
        };
        let status = start(
            port,
            false,
            dummy_paths,
            Some("cohere-transcribe-2.0".to_string()),
        )
        .await?;
        assert_eq!(status.state, "running");
        tokio::time::timeout(Duration::from_secs(3), server)
            .await
            .map_err(|_| "Timed out waiting for adopted server /v1/warmup".to_string())?
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())
    }
}
