use base64::{engine::general_purpose, Engine as _};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::Manager;

// The Mac App Store's trial and purchase, or Google Play's on Android.
#[cfg(not(target_os = "android"))]
mod licensing;
#[cfg(target_os = "android")]
#[path = "licensing_android.rs"]
mod licensing;
#[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
mod usage;

/// Where the app keeps its own files. On Android the app's data folder also
/// holds the web view's own data and caches, so the app's files go in its
/// "files" folder: the size readout then counts them and nothing else.
#[cfg(target_os = "android")]
pub(crate) fn data_dir(app: &tauri::AppHandle) -> PathBuf {
    let dir = app.path().app_data_dir().expect("no app data folder").join("files");
    std::fs::create_dir_all(&dir).ok();
    dir
}

/// The same folder, as a Result for the commands that report a failure.
fn data_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {}", e))?;
    #[cfg(target_os = "android")]
    let dir = dir.join("files");
    Ok(dir)
}

/// The sync code and the address this device is signed in as. Kept in a file
/// next to the board, not in the browser store, so clearing the app's cache
/// does not silently sign the device out. The PASSWORD is never kept.
#[derive(Serialize, Deserialize, Default)]
struct SyncConfig {
    /// Reaches this account's copy on the server. Empty when signed out. The
    /// user never sees it; signing in fetches it.
    #[serde(default)]
    code: String,
    /// Shown in Settings so people know who they are signed in as.
    #[serde(default)]
    email: String,
}

fn sync_config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = data_root(app)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create app data dir: {}", e))?;
    Ok(dir.join("sync.json"))
}

fn read_sync_config(app: &tauri::AppHandle) -> SyncConfig {
    sync_config_path(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_sync_config(app: &tauri::AppHandle, config: &SyncConfig) -> Result<(), String> {
    let path = sync_config_path(app)?;
    let text = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| format!("cannot save sync settings: {}", e))
}

#[tauri::command]
fn sync_code(app: tauri::AppHandle) -> String {
    read_sync_config(&app).code
}

#[tauri::command]
fn set_sync_code(app: tauri::AppHandle, code: String) -> Result<(), String> {
    let mut config = read_sync_config(&app);
    config.code = code;
    write_sync_config(&app, &config)
}

#[tauri::command]
fn sync_email(app: tauri::AppHandle) -> String {
    read_sync_config(&app).email
}

#[tauri::command]
fn set_sync_email(app: tauri::AppHandle, email: String) -> Result<(), String> {
    let mut config = read_sync_config(&app);
    config.email = email;
    write_sync_config(&app, &config)
}

/// Keep a copy of the board as it stands, under a name that says when it was
/// parked. Used when another device's version wins, so nothing this device did
/// is ever thrown away.
#[tauri::command]
fn park_conflict(app: tauri::AppHandle, data: String) -> Result<String, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = board_path(&app)?.with_file_name(format!("board.conflict.{}.json", stamp));
    std::fs::write(&path, data).map_err(|e| format!("cannot keep a copy: {}", e))?;
    Ok(path.to_string_lossy().to_string())
}

/// The board this device and the server last agreed on. Kept between runs, so
/// a change made here while the app was closed or offline can be told from one
/// made on another device.
#[derive(Serialize, Deserialize, Default)]
struct SyncBase {
    /// The account it belongs to; another account's copy says nothing here.
    #[serde(default)]
    code: String,
    /// The server's write time for that copy.
    #[serde(default)]
    stamp: u64,
    #[serde(default)]
    text: String,
    /// When this device's own board was last written. Not stored, only answered.
    #[serde(default)]
    edited: u64,
}

fn sync_base_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(data_root(app)?.join("sync.base.json"))
}

/// The last agreed copy for this account, or an empty one. Also empty when the
/// board file itself is missing: that is a fresh start, not a board with
/// everything deleted.
#[tauri::command]
fn sync_base(app: tauri::AppHandle, code: String) -> SyncBase {
    let edited = board_path(&app).ok()
        .and_then(|p| std::fs::metadata(p).ok())
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let stored = sync_base_path(&app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str::<SyncBase>(&s).ok())
        .unwrap_or_default();
    if edited == 0 || stored.code != code {
        return SyncBase { edited, ..Default::default() };
    }
    SyncBase { edited, ..stored }
}

/// Store the copy both sides now agree on. Written beside and moved into place,
/// so a crash cannot leave half of it.
#[tauri::command]
fn set_sync_base(app: tauri::AppHandle, code: String, text: String, stamp: u64) -> Result<(), String> {
    let path = sync_base_path(&app)?;
    let out = serde_json::to_string(&SyncBase { code, stamp, text, edited: 0 })
        .map_err(|e| format!("cannot write the sync copy: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, out).map_err(|e| format!("cannot save the sync copy: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("cannot replace the sync copy: {e}"))
}

/// Forget it: signed out, or the server has nothing stored.
#[tauri::command]
fn clear_sync_base(app: tauri::AppHandle) -> Result<(), String> {
    let path = sync_base_path(&app)?;
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("cannot remove the sync copy: {e}"))?;
    }
    Ok(())
}

/// Resolve the path to the board file inside the app data directory,
/// creating the directory if it does not exist yet.
fn board_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = data_root(app)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create app data dir: {}", e))?;
    Ok(dir.join("board.json"))
}

/// Resolve (and create) the folder where pasted note images are kept.
fn images_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = data_root(app)?
        .join("images");
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create images dir: {}", e))?;
    Ok(dir)
}

/// Resolve (and create) the folder where attached PDFs are kept.
fn files_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = data_root(app)?
        .join("files");
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create files dir: {}", e))?;
    Ok(dir)
}

/// Keep only the file-name component so a stored name can never escape the folder.
fn safe_name(file_name: &str) -> Result<String, String> {
    std::path::Path::new(file_name)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "invalid image name".to_string())
}

/// Load the saved board JSON. Returns an empty string when no board has been
/// saved yet so the frontend can fall back to its default starter board.
#[tauri::command]
fn load_board(app: tauri::AppHandle) -> Result<String, String> {
    let path = board_path(&app)?;
    if !path.exists() {
        return Ok(String::new());
    }
    std::fs::read_to_string(&path).map_err(|e| format!("cannot read board: {}", e))
}

/// Persist the board JSON to the app data directory.
#[tauri::command]
async fn save_board(app: tauri::AppHandle, data: String) -> Result<(), String> {
    if !licensing::has_access(&app).await {
        return Err(licensing::TRIAL_ENDED.to_string());
    }
    let path = board_path(&app)?;
    std::fs::write(&path, data).map_err(|e| format!("cannot save board: {}", e))
}

/// Write the board JSON to a user-chosen path (used by Export).
#[tauri::command]
async fn export_board(app: tauri::AppHandle, path: String, data: String) -> Result<(), String> {
    if !licensing::has_access(&app).await {
        return Err(licensing::TRIAL_ENDED.to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        // Android: the save box hands back a content:// address, which only
        // the fs plugin's own door can open.
        #[cfg(target_os = "android")]
        {
            use std::io::Write;
            use tauri_plugin_fs::{FilePath, FsExt, OpenOptions};
            let file = path.parse::<FilePath>().map_err(|e| e.to_string())?;
            let mut opts = OpenOptions::new();
            opts.write(true).truncate(true);
            let mut f = app.fs().open(file, opts).map_err(|e| format!("cannot export board: {}", e))?;
            f.write_all(data.as_bytes()).map_err(|e| format!("cannot export board: {}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = &app;
            std::fs::write(&path, data).map_err(|e| format!("cannot export board: {}", e))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Read board JSON from a user-chosen path (used by Import).
#[tauri::command]
async fn import_board(app: tauri::AppHandle, path: String) -> Result<String, String> {
    if !licensing::has_access(&app).await {
        return Err(licensing::TRIAL_ENDED.to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "android")]
        {
            use tauri_plugin_fs::{FilePath, FsExt};
            let file = path.parse::<FilePath>().map_err(|e| e.to_string())?;
            app.fs().read_to_string(file).map_err(|e| format!("cannot import board: {}", e))
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = &app;
            std::fs::read_to_string(&path).map_err(|e| format!("cannot import board: {}", e))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// iPhone and iPad: the save box copies a file that already sits in the
/// app's Documents folder (app-related/apple/ios/saving_files.txt), so the
/// backup is written there under the name the box shows before it opens.
#[tauri::command]
async fn stage_export(app: tauri::AppHandle, file_name: String, data: String) -> Result<(), String> {
    if !licensing::has_access(&app).await {
        return Err(licensing::TRIAL_ENDED.to_string());
    }
    #[cfg(target_os = "ios")]
    {
        let dir = documents_dir()?;
        std::fs::create_dir_all(&dir).map_err(|e| format!("cannot export board: {}", e))?;
        std::fs::write(dir.join(safe_name(&file_name)?), data)
            .map_err(|e| format!("cannot export board: {}", e))
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (file_name, data);
        Err("not used on this platform".to_string())
    }
}

/// The staged copy goes once the save box has closed, saved or not.
#[tauri::command]
fn unstage_export(file_name: String) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        let _ = std::fs::remove_file(documents_dir()?.join(safe_name(&file_name)?));
        Ok(())
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = file_name;
        Ok(())
    }
}

#[cfg(target_os = "ios")]
fn documents_dir() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .map(|h| PathBuf::from(h).join("Documents"))
        .ok_or_else(|| "no Documents folder".to_string())
}

/// Save a pasted image (base64) to the images folder under the given file name.
#[tauri::command]
async fn save_image(app: tauri::AppHandle, file_name: String, data_base64: String) -> Result<(), String> {
    if !licensing::has_access(&app).await {
        return Err(licensing::TRIAL_ENDED.to_string());
    }
    let dir = images_dir(&app)?;
    let bytes = general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|e| format!("cannot decode image: {}", e))?;
    std::fs::write(dir.join(safe_name(&file_name)?), bytes)
        .map_err(|e| format!("cannot save image: {}", e))
}

/// Read a stored image back as base64 for display.
#[tauri::command]
fn load_image(app: tauri::AppHandle, file_name: String) -> Result<String, String> {
    let dir = images_dir(&app)?;
    let bytes = std::fs::read(dir.join(safe_name(&file_name)?))
        .map_err(|e| format!("cannot read image: {}", e))?;
    Ok(general_purpose::STANDARD.encode(bytes))
}

/// Delete a stored image (best effort).
#[tauri::command]
fn delete_image(app: tauri::AppHandle, file_name: String) -> Result<(), String> {
    let dir = images_dir(&app)?;
    let path = dir.join(safe_name(&file_name)?);
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
    Ok(())
}

/// Copy a picked file into the app's own files folder, under the given name.
#[tauri::command]
async fn attach_file(app: tauri::AppHandle, source: String, file_name: String) -> Result<u64, String> {
    if !licensing::has_access(&app).await {
        return Err(licensing::TRIAL_ENDED.to_string());
    }
    let dir = files_dir(&app)?;
    let dest = dir.join(safe_name(&file_name)?);
    std::fs::copy(&source, &dest).map_err(|e| format!("cannot copy file: {}", e))
}

/// Write a pasted file (base64) into the app's files folder.
#[tauri::command]
async fn put_file(app: tauri::AppHandle, file_name: String, data_base64: String) -> Result<(), String> {
    if !licensing::has_access(&app).await {
        return Err(licensing::TRIAL_ENDED.to_string());
    }
    let dir = files_dir(&app)?;
    let bytes = general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|e| format!("cannot decode file: {}", e))?;
    std::fs::write(dir.join(safe_name(&file_name)?), bytes)
        .map_err(|e| format!("cannot save file: {}", e))
}

/// Read a stored file back as base64, so its text can be pulled out.
#[tauri::command]
fn read_file(app: tauri::AppHandle, file_name: String) -> Result<String, String> {
    let dir = files_dir(&app)?;
    let bytes = std::fs::read(dir.join(safe_name(&file_name)?))
        .map_err(|e| format!("cannot read file: {}", e))?;
    Ok(general_purpose::STANDARD.encode(bytes))
}

/// Absolute path of a stored file, so it can be opened with the default app.
#[tauri::command]
fn file_path(app: tauri::AppHandle, file_name: String) -> Result<String, String> {
    let path = files_dir(&app)?.join(safe_name(&file_name)?);
    if !path.exists() {
        return Err("file not found".to_string());
    }
    Ok(path.to_string_lossy().to_string())
}

/// Delete a stored file (best effort).
#[tauri::command]
fn delete_file(app: tauri::AppHandle, file_name: String) -> Result<(), String> {
    let path = files_dir(&app)?.join(safe_name(&file_name)?);
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
    Ok(())
}

/// What the app itself is costing the machine right now: share of the
/// processor since the last look, and share of the memory in use.
#[cfg(windows)]
fn read_usage() -> (String, String) {
    use std::sync::Mutex;
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows::Win32::System::SystemInformation::{
        GetSystemInfo, GlobalMemoryStatusEx, MEMORYSTATUSEX, SYSTEM_INFO,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

    static LAST: Mutex<Option<(u64, std::time::Instant)>> = Mutex::new(None);
    let hundred_ns =
        |time: FILETIME| ((time.dwHighDateTime as u64) << 32) | time.dwLowDateTime as u64;

    unsafe {
        let process = GetCurrentProcess();
        let (mut created, mut exited, mut kernel, mut user) = Default::default();
        let cpu = if GetProcessTimes(
            process,
            &mut created,
            &mut exited,
            &mut kernel,
            &mut user,
        )
        .is_ok()
        {
            let busy = hundred_ns(kernel) + hundred_ns(user);
            let now = std::time::Instant::now();
            let mut cores = SYSTEM_INFO::default();
            GetSystemInfo(&mut cores);
            let cores = cores.dwNumberOfProcessors.max(1) as f64;

            let mut last = LAST.lock().ok();
            let share = match last.as_ref().and_then(|slot| slot.as_ref()) {
                Some((was_busy, was_at)) => {
                    let elapsed = now.duration_since(*was_at).as_secs_f64();
                    if elapsed <= 0.0 {
                        0.0
                    } else {
                        let spent = busy.saturating_sub(*was_busy) as f64 / 10_000_000.0;
                        (spent / elapsed / cores * 100.0).clamp(0.0, 100.0)
                    }
                }
                None => 0.0,
            };
            if let Some(slot) = last.as_mut() {
                **slot = Some((busy, now));
            }
            format!("{:.1}%", share)
        } else {
            "n/a".to_string()
        };

        let mut counters = PROCESS_MEMORY_COUNTERS::default();
        let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        let mut total = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        let ram = if GetProcessMemoryInfo(process, &mut counters, size).is_ok()
            && GlobalMemoryStatusEx(&mut total).is_ok()
            && total.ullTotalPhys > 0
        {
            format!(
                "{:.1}%",
                counters.WorkingSetSize as f64 / total.ullTotalPhys as f64 * 100.0
            )
        } else {
            "n/a".to_string()
        };

        (cpu, ram)
    }
}

/// CPU and memory this process is using, as ready-to-show strings.
#[tauri::command]
fn usage() -> (String, String) {
    #[cfg(windows)]
    {
        read_usage()
    }
    #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
    {
        usage::read_usage()
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "ios", target_os = "android")))]
    {
        ("n/a".to_string(), "n/a".to_string())
    }
}

/// What the user's own data takes up, split the way the app thinks about it.
/// All in bytes.
#[derive(Serialize, Default)]
struct CacheSize {
    /// Everything below added together.
    total: u64,
    /// The board itself: every note's writing, titles, labels and layout.
    notes: u64,
    /// The images folder.
    images: u64,
    /// The files folder, which is PDFs.
    pdfs: u64,
    /// Settings, the sync details, and any parked conflict copies.
    other: u64,
}

fn folder_size(p: &std::path::Path) -> u64 {
    let mut total = 0;
    if let Ok(rd) = std::fs::read_dir(p) {
        for e in rd.filter_map(|e| e.ok()) {
            let path = e.path();
            if path.is_dir() {
                total += folder_size(&path);
            } else if let Ok(m) = e.metadata() {
                total += m.len();
            }
        }
    }
    total
}

/// The board, its images and its PDFs, measured separately. The webview's own
/// cache folder is skipped, since Windows manages that, it dwarfs everything
/// else, and the user cannot do anything about it.
#[tauri::command]
fn cache_size(app: tauri::AppHandle) -> CacheSize {
    let dir = match data_root(&app) {
        Ok(dir) => dir,
        Err(_) => return CacheSize::default(),
    };

    let mut out = CacheSize {
        notes: std::fs::metadata(dir.join("board.json"))
            .map(|m| m.len())
            .unwrap_or(0),
        images: folder_size(&dir.join("images")),
        pdfs: folder_size(&dir.join("files")),
        ..Default::default()
    };

    // Whatever else the app has written, counted so the parts always add up to
    // the figure in the footer.
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.filter_map(|e| e.ok()) {
            let path = e.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if path.is_dir() {
                if name == "EBWebView" || name == "images" || name == "files" {
                    continue;
                }
                out.other += folder_size(&path);
            } else if name != "board.json" {
                if let Ok(m) = e.metadata() {
                    out.other += m.len();
                }
            }
        }
    }

    out.total = out.notes + out.images + out.pdfs + out.other;
    out
}

/// The Mac's title bar follows the app's theme, not the system's.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn set_window_theme(window: tauri::Window, theme: String) -> Result<(), String> {
    let t = if theme == "light" { tauri::Theme::Light } else { tauri::Theme::Dark };
    window.set_theme(Some(t)).map_err(|e| e.to_string())
}

/// iPhone and iPad: the clock and battery at the top follow the app's theme,
/// not the phone's, or they vanish on a page of the same colour. The window
/// is given the app's light or dark look (overrideUserInterfaceStyle).
#[cfg(target_os = "ios")]
#[tauri::command]
fn set_window_theme(webview: tauri::Webview, theme: String) -> Result<(), String> {
    let style: isize = if theme == "light" { 1 } else { 2 };
    webview
        .with_webview(move |platform| unsafe {
            use objc2::{msg_send, runtime::AnyObject};
            let web_view = platform.inner() as *mut AnyObject;
            let window: *mut AnyObject = msg_send![web_view, window];
            if !window.is_null() {
                let _: () = msg_send![window, setOverrideUserInterfaceStyle: style];
            }
        })
        .map_err(|e| e.to_string())
}

/// On Android the frame is the strips behind the status bar and the navigation
/// bar. MainActivity paints them in the page's colour and flips their icons
/// dark or light; left alone, light-mode icons vanish on a light strip.
#[cfg(target_os = "android")]
#[tauri::command]
fn set_window_theme(webview: tauri::Webview, theme: String) -> Result<(), String> {
    let light = theme == "light";
    webview
        .with_webview(move |platform| {
            platform.jni_handle().exec(move |env, activity, _webview| {
                let arg = jni::objects::JValue::Bool(light as jni::sys::jboolean);
                if env.call_method(activity, "setAppTheme", "(Z)V", &[arg]).is_err() {
                    let _ = env.exception_clear();
                }
            });
        })
        .map_err(|e| e.to_string())
}

/// Opens an attached PDF in the phone's own PDF app. The file sits in the
/// app's private folder, which no other app can read, so MainActivity hands
/// it over through the app's file provider with leave to read it.
#[cfg(target_os = "android")]
#[tauri::command]
fn open_attached(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    file_name: String,
    label: Option<String>,
) -> Result<(), String> {
    use tauri::Manager;
    let stored = files_dir(&app)?.join(safe_name(&file_name)?);
    if !stored.exists() {
        return Err("file not found".to_string());
    }
    // The PDF app shows the file's name as its title, and the stored name is a
    // string of letters and numbers. So it gets a copy under the name the
    // person knows, in a folder that is emptied each time.
    let mut path = stored.clone();
    let shown: String = label
        .unwrap_or_default()
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') && !c.is_control())
        .collect();
    let shown = shown.trim().trim_start_matches('.').to_string();
    if !shown.is_empty() {
        if let Ok(cache) = app.path().app_cache_dir() {
            let dir = cache.join("open");
            let _ = std::fs::remove_dir_all(&dir);
            if std::fs::create_dir_all(&dir).is_ok() {
                let name = if shown.to_lowercase().ends_with(".pdf") { shown } else { format!("{shown}.pdf") };
                let copy = dir.join(name);
                if std::fs::copy(&stored, &copy).is_ok() {
                    path = copy;
                }
            }
        }
    }
    let path = path.to_string_lossy().to_string();
    webview
        .with_webview(move |platform| {
            platform.jni_handle().exec(move |env, activity, _webview| {
                let mut call = || -> jni::errors::Result<()> {
                    let p = env.new_string(&path)?;
                    let mime = env.new_string("application/pdf")?;
                    env.call_method(
                        activity,
                        "viewPrivateFile",
                        "(Ljava/lang/String;Ljava/lang/String;)V",
                        &[jni::objects::JValue::Object(&p), jni::objects::JValue::Object(&mime)],
                    )?;
                    Ok(())
                };
                if call().is_err() {
                    let _ = env.exception_clear();
                }
            });
        })
        .map_err(|e| e.to_string())
}

/// The desktop opens an attached PDF from the page (the opener plugin).
#[cfg(not(target_os = "android"))]
#[tauri::command]
fn open_attached(_file_name: String, _label: Option<String>) -> Result<(), String> {
    Err("not used on this platform".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init());
    // StoreKit for the App Store's trial and purchase, on the Mac and on
    // iPhone and iPad (licensing.rs).
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        builder = builder.plugin(tauri_plugin_iap::init());
    }
    // Google Play's purchase, and the fs plugin, which is the only way to
    // write to the address Android's save box hands back.
    #[cfg(all(target_os = "android", not(any(huawei, amazon))))]
    {
        builder = builder
            .plugin(tauri_plugin_iap::init())
            .plugin(tauri_plugin_fs::init());
    }
    // The AppGallery build: HUAWEI IAP in place of Google Play's.
    #[cfg(all(target_os = "android", any(huawei, amazon)))]
    {
        builder = builder
            .plugin(licensing::other_store::init())
            .plugin(tauri_plugin_fs::init());
    }
    builder
        .setup(|_app| {
            // On iPhone and iPad the web view's scroll area is inset by the
            // notch and the home indicator, so the page lays out in the
            // middle of the screen and the system paints the strips above and
            // below in its own colour. Turning that off lets the page cover
            // the whole screen; the CSS pads the edges with the safe-area
            // values instead (app-related/apple/ios/iOS_ui.txt).
            #[cfg(target_os = "ios")]
            {
                use tauri::Manager;
                if let Some(window) = _app.get_webview_window("main") {
                    let _ = window.with_webview(|webview| unsafe {
                        use objc2::{msg_send, runtime::AnyObject};
                        let web_view = webview.inner() as *mut AnyObject;
                        let scroll_view: *mut AnyObject = msg_send![web_view, scrollView];
                        // UIScrollViewContentInsetAdjustmentNever
                        let _: () = msg_send![scroll_view, setContentInsetAdjustmentBehavior: 2isize];
                        // The page never scrolls as a whole, only the lists
                        // inside it do.
                        let _: () = msg_send![scroll_view, setBounces: false];
                    });
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_board,
            save_board,
            export_board,
            import_board,
            stage_export,
            unstage_export,
            save_image,
            load_image,
            delete_image,
            attach_file,
            put_file,
            read_file,
            file_path,
            delete_file,
            sync_code,
            set_sync_code,
            sync_email,
            set_sync_email,
            park_conflict,
            sync_base,
            set_sync_base,
            clear_sync_base,
            usage,
            cache_size,
            set_window_theme,
            open_attached,
            licensing::iap_status,
            licensing::iap_price,
            licensing::iap_start_trial,
            licensing::iap_buy,
            licensing::iap_restore
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
