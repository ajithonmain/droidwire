//! Droidwire backend proof: the commands behind window.droidwire (see ../src/bridge.ts).

mod adb;
mod bar;
mod checksum;
mod dialogs;
mod drag;
mod edit;
mod import;
mod menu;
mod import_new;
mod mirror;
mod notify;
mod panel;
mod parse;
mod preview;
mod queue;
mod settings;
mod store;
mod clip;
mod helper;
mod icons;
mod suite;
mod tools;
mod updates;
mod desk;
mod windows;
mod wireless;

use adb::{Adb, Storage};
use parse::{join_inside, operation_id, remote_path, unique_name, DeviceRow, FileNode};
use preview::{Preview, Previews};
use queue::{DeviceContext, Event, Queue, Recheck, RestartOptions, Summary, View};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use settings::{downloads_dir, Settings};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewWindow, WindowEvent};
use tokio::sync::oneshot;
use wireless::{Outcome, Wireless};

type Res<T> = Result<T, String>;

struct App {
    adb: Arc<Adb>,
    queue: Arc<Queue>,
    jobs: store::Status,
    previews: Previews,
    edits: edit::Edits,
    wireless: Arc<Wireless>,
    mirror: Arc<mirror::Mirror>,
    windows: Arc<windows::Windows>,
    desk: Arc<desk::Desk>,
    clip: clip::Clip,
    /// One look for new photos at a time.
    importing: tokio::sync::Mutex<()>,
    /// Chosen on the start screen: "adb" or "wireless".
    connection: Mutex<String>,
    data_dir: PathBuf,
    updates: updates::Updates,
    /// Nodes of an in-app drag, read back when they are dropped on another folder.
    drag: Mutex<Option<Value>>,
    /// Finder may still be copying after a drop, so these live until quit.
    drag_dirs: Mutex<Vec<PathBuf>>,
}

/// The phone captured when the work was requested wins over whatever is selected now.
fn serial_for(app: &App, ctx: Option<DeviceContext>) -> Res<String> {
    match ctx {
        Some(c) if c.transport != "adb" => Err("Only ADB is available in this version".into()),
        Some(c) if c.serial.is_empty() || c.serial.starts_with('-') || c.serial.len() > 256 => Err("Invalid device serial".into()),
        Some(c) => Ok(c.serial),
        None => app.adb.active.lock().unwrap().clone().ok_or_else(|| "No device selected".into()),
    }
}

#[derive(Serialize)]
struct Device {
    serial: String,
    state: &'static str,
    model: String,
}

#[derive(Serialize)]
struct Devices {
    devices: Vec<Device>,
    active: Option<String>,
    issues: Vec<DeviceRow>,
}

#[tauri::command]
async fn get_devices(app: State<'_, App>) -> Res<Devices> {
    let (found, issues) = app.adb.devices().await?;
    if found.is_empty() || *app.connection.lock().unwrap() == "wireless" {
        app.wireless.restore(&found);
    }
    let mut devices = Vec::new();
    for d in found {
        devices.push(Device { model: app.adb.model(&d.serial).await, serial: d.serial, state: "device" });
    }
    let mut active = app.adb.active.lock().unwrap();
    if !devices.iter().any(|d| Some(&d.serial) == active.as_ref()) {
        *active = devices.first().map(|d| d.serial.clone());
    }
    let issues = if devices.is_empty() { issues } else { vec![] };
    Ok(Devices { devices, active: active.clone(), issues })
}

#[tauri::command]
fn set_device(app: State<App>, serial: String) {
    *app.adb.active.lock().unwrap() = Some(serial);
}

#[tauri::command]
fn eject_device(app: State<App>, serial: String) {
    let mut active = app.adb.active.lock().unwrap();
    if active.as_ref() == Some(&serial) {
        *active = None;
    }
    app.wireless.disconnect(&serial);
    app.mirror.stop_for(&serial);
    app.windows.close_for(&serial);
    app.clip.stop(&serial);
    app.adb.ejected.lock().unwrap().insert(serial);
}

#[tauri::command]
fn set_connection_type(app: State<App>, kind: String) -> Res<()> {
    if kind != "adb" && kind != "wireless" {
        return Err("Not available in this version yet".into());
    }
    *app.connection.lock().unwrap() = kind;
    Ok(())
}

#[tauri::command]
fn get_connection_type(app: State<App>) -> String {
    app.connection.lock().unwrap().clone()
}

#[tauri::command]
async fn adb_pair(app: State<'_, App>, host_port: String, code: String) -> Res<Outcome> {
    Ok(app.wireless.pair(&host_port, &code).await)
}

#[tauri::command]
async fn adb_connect(app: State<'_, App>, host_port: String) -> Res<Outcome> {
    Ok(app.wireless.connect(&host_port).await)
}

#[tauri::command]
fn qr_pair_start(app: State<App>) -> Res<String> {
    app.wireless.start_qr()
}

#[tauri::command]
fn qr_pair_stop(app: State<App>) {
    app.wireless.stop_qr()
}

#[tauri::command]
fn uneject_all(app: State<App>) {
    app.adb.ejected.lock().unwrap().clear();
}

#[tauri::command]
async fn device_info(app: State<'_, App>) -> Res<Value> {
    let serial = serial_for(&app, None)?;
    Ok(json!({ "name": app.adb.model(&serial).await, "battery": app.adb.battery(&serial).await }))
}

#[tauri::command]
async fn list_files(app: State<'_, App>, dir_path: String, ctx: Option<DeviceContext>) -> Res<Vec<FileNode>> {
    app.adb.list(&serial_for(&app, ctx)?, remote_path(&dir_path)?).await
}

#[tauri::command]
async fn storage(app: State<'_, App>, ctx: Option<DeviceContext>) -> Res<Storage> {
    app.adb.storage(&serial_for(&app, ctx)?).await
}

#[tauri::command]
async fn dir_size(app: State<'_, App>, remote_path: String, ctx: Option<DeviceContext>) -> Res<Option<u64>> {
    Ok(app.adb.dir_size(&serial_for(&app, ctx)?, parse::remote_path(&remote_path)?).await)
}

#[tauri::command]
fn queue_snapshot(app: State<App>) -> Vec<View> {
    app.queue.snapshot()
}

#[tauri::command]
async fn queue_download(app: State<'_, App>, remote_path: String, file_name: String, id: String, ctx: DeviceContext, kind: String) -> Res<()> {
    let device = DeviceContext { transport: "adb".into(), serial: serial_for(&app, Some(ctx))? };
    let (id, remote) = (operation_id(&id)?, parse::remote_path(&remote_path)?);
    if kind == "folder" {
        let name = file_name.strip_suffix(".zip").unwrap_or(&file_name);
        return app.queue.download_folder(id, remote, join_inside(&downloads_dir(&app.data_dir)?, &format!("{}.zip", parse::safe_file_name(name)?))?, device).await;
    }
    app.queue.download(id, remote, join_inside(&downloads_dir(&app.data_dir)?, &file_name)?, device).await
}

/// Downloads one file and waits for it. Resolves with where it is; never replaces a file.
#[tauri::command]
async fn pull_file(app: State<'_, App>, remote_path: String, file_name: String, id: String, ctx: DeviceContext) -> Res<PathBuf> {
    let device = DeviceContext { transport: "adb".into(), serial: serial_for(&app, Some(ctx))? };
    let (dir, name) = (downloads_dir(&app.data_dir)?, parse::safe_file_name(&file_name)?);
    let name = if dir.join(&name).exists() { unique_name(&name, |c| dir.join(c).exists()) } else { name };
    let dest = join_inside(&dir, &name)?;
    app.queue.download(operation_id(&id)?, parse::remote_path(&remote_path)?, dest.clone(), device).await?;
    app.queue.outcome(&id).await.map(|_| dest).map_err(|(_, reason)| reason)
}

#[tauri::command]
async fn install_apk(app: State<'_, App>, local_path: PathBuf, ctx: Option<DeviceContext>) -> Res<()> {
    tools::install(&app.adb, &serial_for(&app, ctx)?, &local_path).await
}

#[tauri::command]
async fn battery_detail(app: State<'_, App>, ctx: Option<DeviceContext>) -> Res<tools::Battery> {
    tools::battery(&app.adb, &serial_for(&app, ctx)?).await
}

#[tauri::command]
async fn device_detail(app: State<'_, App>, ctx: Option<DeviceContext>) -> Res<tools::Details> {
    tools::details(&app.adb, &serial_for(&app, ctx)?).await
}

#[tauri::command]
async fn storage_detail(app: State<'_, App>, ctx: Option<DeviceContext>) -> Res<Vec<tools::Mount>> {
    tools::mounts(&app.adb, &serial_for(&app, ctx)?).await
}

#[tauri::command]
async fn list_apps(app: State<'_, App>, include_system: bool, ctx: Option<DeviceContext>) -> Res<Vec<tools::InstalledApp>> {
    tools::apps(&app.adb, &serial_for(&app, ctx)?, include_system).await
}

/// These two act on the phone itself, so the phone must be named, never assumed.
#[tauri::command]
async fn phone_action(app: State<'_, App>, action: String, ctx: DeviceContext) -> Res<()> {
    tools::press(&app.adb, &serial_for(&app, Some(ctx))?, &action).await
}

#[tauri::command]
async fn launch_app(app: State<'_, App>, pkg: String, ctx: DeviceContext) -> Res<()> {
    tools::launch(&app.adb, &serial_for(&app, Some(ctx))?, &pkg).await
}

/// These answer with a result object instead of an error: the screens show a message per kind of problem.
#[tauri::command]
async fn capabilities(app: State<'_, App>, ctx: DeviceContext) -> Res<Value> {
    Ok(mirror::answer(app.mirror.capabilities(&serial_for(&app, Some(ctx))?).await))
}

#[tauri::command]
fn mirror_status(app: State<App>) -> mirror::Status {
    app.mirror.status()
}

#[tauri::command]
async fn mirror_start(app: State<'_, App>, options: mirror::Options, ctx: DeviceContext, expected_device_key: Option<String>) -> Res<Value> {
    let serial = serial_for(&app, Some(ctx))?;
    Ok(mirror::answer(app.mirror.start(options, serial, expected_device_key).await))
}

#[tauri::command]
async fn mirror_stop(app: State<'_, App>, session_id: String) -> Res<mirror::Status> {
    Ok(app.mirror.stop(&session_id).await)
}

#[tauri::command]
async fn mirror_nav(app: State<'_, App>, session_id: String, action: String) -> Res<Value> {
    Ok(mirror::answer(app.mirror.nav(&session_id, &action).await))
}

#[tauri::command]
async fn mirror_record(app: State<'_, App>, session_id: String, on: bool) -> Res<Value> {
    Ok(mirror::answer(app.mirror.record(&session_id, on, || downloads_dir(&app.data_dir)).await))
}

#[tauri::command]
async fn contacts(app: State<'_, App>, ctx: DeviceContext) -> Res<Vec<suite::Contact>> {
    suite::contacts(&app.adb, &serial_for(&app, Some(ctx))?).await
}

#[tauri::command]
async fn clip_phone(app: State<'_, App>, ctx: DeviceContext) -> Res<clip::PhoneText> {
    app.clip.phone(&serial_for(&app, Some(ctx))?).await
}

#[tauri::command]
async fn clip_to_mac(app: State<'_, App>, ctx: DeviceContext) -> Res<()> {
    app.clip.to_mac(&serial_for(&app, Some(ctx))?).await
}

#[tauri::command]
async fn clip_to_phone(app: State<'_, App>, ctx: DeviceContext) -> Res<()> {
    app.clip.to_phone(&serial_for(&app, Some(ctx))?).await
}

#[tauri::command]
async fn clip_sync(app: State<'_, App>, on: bool, ctx: DeviceContext) -> Res<()> {
    if on { app.clip.start(&serial_for(&app, Some(ctx))?) } else { app.clip.stop(&ctx.serial) }
    Ok(())
}

#[tauri::command]
async fn queue_upload(app: State<'_, App>, local_path: String, remote_dir: String, dest_name: String, id: String, ctx: DeviceContext) -> Res<()> {
    let local = PathBuf::from(&local_path);
    if !local.is_absolute() {
        return Err("Invalid local path".into());
    }
    let device = DeviceContext { transport: "adb".into(), serial: serial_for(&app, Some(ctx))? };
    let remote = format!("{}/{}", remote_path(&remote_dir)?.trim_end_matches('/'), parse::safe_file_name(&dest_name)?);
    app.queue.upload(operation_id(&id)?, local, remote_path(&remote)?, device).await
}

#[tauri::command]
fn delete_local_file(app: State<App>, local_path: String) -> Res<()> {
    app.queue.delete_uploaded(Path::new(&local_path))
}

#[tauri::command]
async fn delete_file(app: State<'_, App>, path: String, ctx: Option<DeviceContext>) -> Res<()> {
    app.adb.delete(&serial_for(&app, ctx)?, remote_path(&path)?).await
}

#[tauri::command]
async fn rename_file(app: State<'_, App>, from: String, to: String, ctx: Option<DeviceContext>) -> Res<()> {
    app.adb.rename(&serial_for(&app, ctx)?, remote_path(&from)?, remote_path(&to)?).await
}

#[tauri::command]
async fn move_file(app: State<'_, App>, from: String, to: String, ctx: Option<DeviceContext>) -> Res<()> {
    app.adb.relocate(&serial_for(&app, ctx)?, "mv", remote_path(&from)?, remote_path(&to)?).await
}

#[tauri::command]
async fn copy_file(app: State<'_, App>, from: String, to: String, ctx: Option<DeviceContext>) -> Res<()> {
    app.adb.relocate(&serial_for(&app, ctx)?, "cp -r", remote_path(&from)?, remote_path(&to)?).await
}

#[tauri::command]
async fn mkdir(app: State<'_, App>, path: String, ctx: Option<DeviceContext>) -> Res<()> {
    app.adb.mkdir(&serial_for(&app, ctx)?, remote_path(&path)?).await
}

#[tauri::command]
async fn find_files(app: State<'_, App>, dir_path: String, query: String, ctx: Option<DeviceContext>) -> Res<Vec<FileNode>> {
    if query.is_empty() || query.len() > 256 {
        return Err("Invalid query".into());
    }
    app.adb.find(&serial_for(&app, ctx)?, remote_path(&dir_path)?, &query).await
}

#[tauri::command]
async fn stat_file(app: State<'_, App>, path: String, ctx: Option<DeviceContext>) -> Res<Option<Value>> {
    let Ok(serial) = serial_for(&app, ctx) else { return Ok(None) };
    let found = app.adb.permissions(&serial, remote_path(&path)?).await;
    Ok(found.map(|(permissions, octal, modified)| json!({ "permissions": permissions, "octal": octal, "modified": modified })))
}

#[tauri::command]
async fn du_children(app: State<'_, App>, dir_path: String, ctx: Option<DeviceContext>) -> Res<Value> {
    let (entries, total) = app.adb.du_children(&serial_for(&app, ctx)?, remote_path(&dir_path)?).await?;
    Ok(json!({ "entries": entries, "totalBytes": total }))
}

#[tauri::command]
fn queue_cancel(app: State<App>, id: String) {
    app.queue.cancel(&id)
}

#[tauri::command]
fn queue_pause(app: State<App>, id: String) {
    app.queue.pause(&id)
}

#[tauri::command]
fn queue_resume(app: State<App>, id: String) {
    app.queue.resume(&id)
}

#[tauri::command]
fn queue_reorder(app: State<App>, id: String, dir: String) {
    app.queue.reorder(&id, dir == "up")
}

#[tauri::command]
async fn queue_dismiss(app: State<'_, App>, id: String) -> Res<()> {
    app.queue.dismiss(&id).await
}

#[tauri::command]
async fn queue_retry(app: State<'_, App>, id: String) -> Res<()> {
    app.queue.retry(&id).await
}

#[tauri::command]
async fn jobs_list(app: State<'_, App>) -> Res<Vec<Summary>> {
    Ok(app.queue.summaries().await)
}

#[tauri::command]
fn jobs_status(app: State<App>) -> store::Status {
    app.jobs.clone()
}

#[tauri::command]
async fn jobs_restart(app: State<'_, App>, id: String, options: Option<RestartOptions>) -> Res<Option<Summary>> {
    app.queue.restart(operation_id(&id)?, options.unwrap_or_default()).await?;
    Ok(app.queue.summaries().await.into_iter().find(|j| j.id == id))
}

#[tauri::command]
async fn jobs_recheck(app: State<'_, App>, id: String) -> Res<Recheck> {
    app.queue.recheck(operation_id(&id)?).await
}

#[tauri::command]
async fn jobs_dismiss(app: State<'_, App>, id: String) -> Res<()> {
    app.queue.dismiss(operation_id(&id)?).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DragFile {
    remote_path: String,
    file_name: String,
}

/// Hands the files to macOS as a real drag. Resolves when the drag ends, not when a promised copy is complete.
#[tauri::command]
async fn start_drag(app: State<'_, App>, window: WebviewWindow, drag_files: Vec<DragFile>, ctx: Option<DeviceContext>) -> Res<bool> {
    if drag_files.is_empty() || drag_files.len() > 500 {
        return Ok(false);
    }
    let serial = serial_for(&app, ctx)?;
    let mut items = Vec::new();
    for f in drag_files {
        items.push(drag::Item { remote: remote_path(&f.remote_path)?.into(), name: parse::safe_file_name(&f.file_name)? });
    }
    let load = match drag::fetch_quickly(&app.adb, &serial, &items, drag::AT_ONCE).await? {
        Some((dir, paths)) => {
            app.drag_dirs.lock().unwrap().push(dir);
            drag::Load::Files(paths)
        }
        None => {
            let device = DeviceContext { transport: "adb".into(), serial };
            drag::Load::Promises(items.into_iter().map(|item| drag::Promise { queue: app.queue.clone(), device: device.clone(), item }).collect())
        }
    };
    let (tx, rx) = oneshot::channel();
    let handle = window.app_handle().clone();
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let tx = Arc::new(Mutex::new(Some(tx)));
            let answer = move |r: Res<bool>, tx: &Mutex<Option<oneshot::Sender<Res<bool>>>>| {
                if let Some(tx) = tx.lock().unwrap().take() {
                    let _ = tx.send(r);
                }
            };
            let done = tx.clone();
            let ended = move |taken: bool, over_us: bool| {
                // Dropped elsewhere: the next drop onto this window must not be taken for these files
                if !(taken && over_us) {
                    *handle.state::<App>().drag.lock().unwrap() = None;
                }
                answer(Ok(taken), &done);
            };
            let started = match (target.ns_window(), objc2::MainThreadMarker::new()) {
                // SAFETY: Tauri returns this window's live NSWindow, and we are on the main thread.
                (Ok(w), Some(mtm)) => drag::begin(unsafe { &*(w as *const objc2_app_kit::NSWindow) }, load, mtm, ended),
                _ => Err("The window is gone".into()),
            };
            if let Err(e) = started {
                answer(Err(e), &tx);
            }
        })
        .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn edit_open(app: State<'_, App>, remote_path: String, file_name: String, ctx: Option<DeviceContext>) -> Res<()> {
    app.edits.open(&serial_for(&app, ctx)?, parse::remote_path(&remote_path)?, &parse::safe_file_name(&file_name)?).await
}

/// No preview is an ordinary answer, whatever the reason.
#[tauri::command]
async fn preview_file(app: State<'_, App>, remote_path: String, file_name: String, ctx: Option<DeviceContext>) -> Res<Option<Preview>> {
    Ok(app.previews.file(&serial_for(&app, ctx)?, parse::remote_path(&remote_path)?, &file_name).await)
}

#[tauri::command]
async fn video_thumb(app: State<'_, App>, remote_path: String, size: u64, ctx: Option<DeviceContext>) -> Res<Option<String>> {
    Ok(app.previews.video(&serial_for(&app, ctx)?, parse::remote_path(&remote_path)?, size).await)
}

#[tauri::command]
fn drag_store(app: State<App>, payload: Option<Value>) {
    *app.drag.lock().unwrap() = payload;
}

#[tauri::command]
fn drag_retrieve(app: State<App>) -> Option<Value> {
    app.drag.lock().unwrap().take()
}

#[tauri::command(async)]
fn local_conflict_check(app: State<App>, file_name: String) -> Res<Value> {
    let dir = downloads_dir(&app.data_dir)?;
    let name = parse::safe_file_name(&file_name)?;
    let exists = dir.join(&name).exists();
    let unique = if exists { unique_name(&name, |c| dir.join(c).exists()) } else { name };
    Ok(json!({ "exists": exists, "uniqueName": unique }))
}

fn open(args: &[&std::ffi::OsStr]) -> Res<()> {
    std::process::Command::new("/usr/bin/open").args(args).status().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
async fn show_in_finder(file_path: String) -> Res<()> {
    if !Path::new(&file_path).is_absolute() || !Path::new(&file_path).exists() {
        return Err("File not found".into());
    }
    open(&["-R".as_ref(), file_path.as_ref()])
}

#[tauri::command]
async fn open_downloads(app: State<'_, App>) -> Res<()> {
    open(&[downloads_dir(&app.data_dir)?.as_os_str()])
}

#[tauri::command(async)]
fn get_download_dir(app: State<App>) -> Res<PathBuf> {
    downloads_dir(&app.data_dir)
}

#[tauri::command(async)]
fn set_download_dir(app: State<App>, dir_path: PathBuf) -> Res<()> {
    if !dir_path.is_absolute() || !dir_path.is_dir() {
        return Err("Not a folder".into());
    }
    settings::update(&app.data_dir, |s| s.download_dir = Some(dir_path))
}

#[tauri::command]
async fn pick_download_dir(app: AppHandle, window: WebviewWindow) -> Res<Option<PathBuf>> {
    let (tx, rx) = oneshot::channel();
    let tx = Mutex::new(Some(tx));
    app.run_on_main_thread(move || {
        let (Ok(ns_window), Some(mtm)) = (window.ns_window(), objc2::MainThreadMarker::new()) else { return };
        // SAFETY: Tauri returns this window's live NSWindow, and we are on the main thread.
        let ns_window = unsafe { &*ns_window.cast::<objc2_app_kit::NSWindow>() };
        dialogs::pick_folder(ns_window, mtm, move |dir| {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(dir);
            }
        });
    })
    .map_err(|e| e.to_string())?;
    rx.await.map_err(|_| "Could not open the folder chooser".into())
}

/// Files on this Mac to send to the phone.
#[tauri::command]
async fn pick_files(app: AppHandle, window: WebviewWindow, message: String) -> Res<Vec<PathBuf>> {
    let (tx, rx) = oneshot::channel();
    let tx = Mutex::new(Some(tx));
    app.run_on_main_thread(move || {
        let (Ok(ns_window), Some(mtm)) = (window.ns_window(), objc2::MainThreadMarker::new()) else { return };
        // SAFETY: Tauri returns this window's live NSWindow, and we are on the main thread.
        let ns_window = unsafe { &*ns_window.cast::<objc2_app_kit::NSWindow>() };
        dialogs::pick_files(ns_window, mtm, &message, move |files| {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(files);
            }
        });
    })
    .map_err(|e| e.to_string())?;
    rx.await.map_err(|_| "Could not open the file chooser".into())
}

#[tauri::command]
async fn app_faces(app: State<'_, App>, packages: Vec<String>, ctx: DeviceContext) -> Res<Vec<icons::AppFace>> {
    icons::faces(&app.adb, &serial_for(&app, Some(ctx))?, &packages).await
}

#[tauri::command]
async fn photos(app: State<'_, App>, ctx: DeviceContext) -> Res<Vec<FileNode>> {
    suite::photos(&app.adb, &serial_for(&app, Some(ctx))?).await
}

#[tauri::command]
async fn chat_files(app: State<'_, App>, ctx: DeviceContext) -> Res<Vec<FileNode>> {
    suite::chat_files(&app.adb, &serial_for(&app, Some(ctx))?).await
}

/// Queues the photos taken since this was switched on. 0 when it is off, or when another window is asking already.
#[tauri::command]
async fn auto_import(app: State<'_, App>, ctx: DeviceContext) -> Res<usize> {
    let Some(since) = Settings::read(&app.data_dir).auto_import_since else { return Ok(0) };
    let Ok(_only) = app.importing.try_lock() else { return Ok(0) };
    let device = DeviceContext { transport: "adb".into(), serial: serial_for(&app, Some(ctx))? };
    import_new::run(&app.queue, &app.adb, &app.data_dir, &downloads_dir(&app.data_dir)?, since, device).await
}

#[tauri::command]
fn phone_windows(app: State<App>) -> Vec<windows::Info> {
    app.windows.list()
}

/// Opens an app, or the desktop, in a window of its own.
#[tauri::command]
async fn window_open(handle: AppHandle, app: State<'_, App>, mut wish: windows::Wish, ctx: DeviceContext) -> Res<()> {
    let serial = serial_for(&app, Some(ctx))?;
    wish.pixels = wish.place.and_then(|p| bar::reachable(&handle, p)).unwrap_or(0.0);
    wish.place = wish.place.filter(|_| wish.pixels > 0.0);
    let icon = match &wish.pkg {
        Some(pkg) => icons::faces(&app.adb, &serial, std::slice::from_ref(pkg)).await.ok().and_then(|mut f| f.pop()).map(|f| f.icon),
        None => None,
    };
    app.windows.open(serial, wish, icon).await
}

#[tauri::command]
fn window_close(app: State<App>, id: String) {
    app.windows.close(&id);
}

#[tauri::command]
fn window_focus(app: State<App>, id: String) {
    app.windows.focus(&id);
}

#[tauri::command]
async fn window_on_desktop(app: State<'_, App>, pkg: String, ctx: DeviceContext) -> Res<()> {
    let serial = serial_for(&app, Some(ctx))?;
    match app.desk.start_package(&serial, &pkg) {
        true => Ok(()),
        // No taskbar on this phone
        false => app.windows.on_desktop(&serial, &pkg).await,
    }
}

#[tauri::command]
fn desk_state(app: State<App>) -> Value {
    app.desk.state()
}

/// Something the taskbar or its menu wants done on the desktop.
#[tauri::command]
fn desk_do(app: State<App>, act: desk::Act) -> Res<()> {
    app.desk.act(act)
}

/// Opens the launcher or the menu of one app above the taskbar, or closes it when it is open.
#[tauri::command]
fn desk_menu(handle: AppHandle, menu: Option<desk::Menu>) -> Res<()> {
    let app = handle.clone();
    handle.run_on_main_thread(move || desk::menu(&app, menu)).map_err(|e| e.to_string())
}

/// The open windows of this phone and where they are, to open them like this again.
#[tauri::command(async)]
fn window_places(handle: AppHandle, app: State<App>, ctx: DeviceContext) -> Res<Vec<Value>> {
    let serial = serial_for(&app, Some(ctx))?;
    let open: Vec<_> = app.windows.processes().into_iter().filter(|(i, _)| i.serial == serial).collect();
    let places = bar::pictures(&handle, open.iter().map(|(_, pid)| *pid).collect());
    let place = |pid: i32| places.iter().find(|(p, _)| *p == pid).map(|(_, place)| *place);
    Ok(open.into_iter().map(|(i, pid)| json!({ "pkg": i.pkg, "name": i.name, "scale": i.scale, "place": place(pid) })).collect())
}

#[tauri::command]
async fn photo_thumb(app: State<'_, App>, remote_path: String, file_name: String, size: u64, ctx: DeviceContext) -> Res<Option<preview::Thumb>> {
    Ok(app.previews.photo(&serial_for(&app, Some(ctx))?, parse::remote_path(&remote_path)?, &file_name, size).await)
}

#[tauri::command]
async fn large_files(app: State<'_, App>, ctx: DeviceContext) -> Res<Vec<FileNode>> {
    suite::large_files(&app.adb, &serial_for(&app, Some(ctx))?).await
}

/// Which of these files seem to be on this Mac already.
#[tauri::command(async)]
fn mac_copies(app: State<App>, files: Vec<suite::Wanted>) -> Res<Vec<Option<PathBuf>>> {
    let (saved, dir) = (app.queue.saved_files(), downloads_dir(&app.data_dir)?);
    Ok(files.iter().map(|f| suite::mac_copy(f, &saved, &dir)).collect())
}

/// Frees room: only when the Mac holds an identical copy, checked now.
#[tauri::command]
async fn remove_copied(app: State<'_, App>, file: suite::Wanted, ctx: DeviceContext) -> Res<()> {
    let serial = serial_for(&app, Some(ctx))?;
    let copy = suite::mac_copy(&file, &app.queue.saved_files(), &downloads_dir(&app.data_dir)?).ok_or("There is no copy on this Mac, so the file was kept")?;
    suite::remove_copied(&app.adb, &serial, remote_path(&file.path)?, &copy).await
}

#[tauri::command]
async fn trash_put(app: State<'_, App>, path: String, ctx: DeviceContext) -> Res<String> {
    suite::trash_put(&app.adb, &serial_for(&app, Some(ctx))?, remote_path(&path)?).await
}

#[tauri::command]
async fn trash_list(app: State<'_, App>, ctx: DeviceContext) -> Res<Vec<suite::Trashed>> {
    suite::trash_list(&app.adb, &serial_for(&app, Some(ctx))?).await
}

#[tauri::command]
async fn trash_restore(app: State<'_, App>, id: String, ctx: DeviceContext) -> Res<String> {
    suite::trash_restore(&app.adb, &serial_for(&app, Some(ctx))?, &id).await
}

#[tauri::command]
async fn trash_delete(app: State<'_, App>, ids: Vec<String>, ctx: DeviceContext) -> Res<()> {
    suite::trash_delete(&app.adb, &serial_for(&app, Some(ctx))?, &ids).await
}

#[tauri::command]
async fn notices(app: State<'_, App>, ctx: DeviceContext) -> Res<Vec<suite::Notice>> {
    suite::notices(&app.adb, &serial_for(&app, Some(ctx))?).await
}

#[tauri::command]
async fn now_playing(app: State<'_, App>, ctx: DeviceContext) -> Res<Option<suite::Playing>> {
    suite::now_playing(&app.adb, &serial_for(&app, Some(ctx))?).await
}

#[tauri::command]
async fn call_state(app: State<'_, App>, ctx: DeviceContext) -> Res<&'static str> {
    suite::call_state(&app.adb, &serial_for(&app, Some(ctx))?).await
}

#[tauri::command]
async fn call_action(app: State<'_, App>, action: String, number: Option<String>, ctx: DeviceContext) -> Res<()> {
    suite::call(&app.adb, &serial_for(&app, Some(ctx))?, &action, number.as_deref()).await
}

/// Saves a picture of the phone's screen in the download folder.
#[tauri::command]
async fn screenshot(app: State<'_, App>, ctx: DeviceContext) -> Res<PathBuf> {
    let png = suite::screenshot(&app.adb, &serial_for(&app, Some(ctx))?).await?;
    let dir = downloads_dir(&app.data_dir)?;
    let name = format!("Phone screenshot {}.png", chrono::Local::now().format("%Y-%m-%d at %H.%M.%S"));
    let name = if dir.join(&name).exists() { unique_name(&name, |c| dir.join(c).exists()) } else { name };
    std::fs::write(dir.join(&name), png).map_err(|e| e.to_string())?;
    Ok(dir.join(name))
}

fn settings_value(app: &App) -> Value {
    let s = Settings::read(&app.data_dir);
    json!({ "verifyTransfers": s.verifies_transfers(), "checkForUpdates": s.checks_for_updates(), "autoImport": s.auto_import_since.is_some() })
}

#[tauri::command(async)]
fn get_settings(app: State<App>) -> Value {
    settings_value(&app)
}

#[tauri::command(async)]
fn set_settings(handle: AppHandle, app: State<App>, verify_transfers: Option<bool>, check_for_updates: Option<bool>, auto_import: Option<bool>) -> Res<Value> {
    settings::update(&app.data_dir, |s| {
        s.verify_transfers = verify_transfers.or(s.verify_transfers);
        s.check_for_updates_on_launch = check_for_updates.or(s.check_for_updates_on_launch);
        s.auto_import_since = match auto_import {
            Some(true) => s.auto_import_since.or(Some(store::now_ms() as i64)),
            Some(false) => None,
            None => s.auto_import_since,
        };
    })?;
    let now = Settings::read(&app.data_dir);
    app.queue.check_new.store(now.verifies_transfers(), std::sync::atomic::Ordering::SeqCst);
    menu::show_settings(&handle, now.checks_for_updates(), now.verifies_transfers());
    Ok(settings_value(&app))
}

#[tauri::command]
async fn notify(title: String, body: String) -> Res<()> {
    if title.len() > 200 || body.len() > 500 {
        return Err("Notification too long".into());
    }
    notify::send(title, body).await.map_err(|e| e.to_string())?
}

/// The check at launch; does nothing when the user turned it off.
#[tauri::command]
async fn check_update_silent(app: State<'_, App>) -> Res<Option<updates::Check>> {
    if !Settings::read(&app.data_dir).checks_for_updates() {
        return Ok(None);
    }
    Ok(app.updates.check().await)
}

#[tauri::command]
async fn open_release_page(app: State<'_, App>) -> Res<()> {
    open(&[app.updates.page().as_ref()])
}

/// A summary, then the full texts; the Licenses window splits them at the marker.
#[tauri::command(async)]
fn get_licenses(app: AppHandle) -> Res<String> {
    let dir = app.path().resource_dir().map_err(|e| e.to_string())?;
    let read = |name: &str| std::fs::read_to_string(dir.join(name)).map_err(|e| e.to_string());
    Ok(format!("{}\n\n<<<FULL-TEXTS>>>\n{}", read("THIRD-PARTY-NOTICES.md")?, read("THIRD-PARTY-LICENSES.txt")?))
}

#[tauri::command]
fn show_about(app: AppHandle) -> Res<()> {
    app.run_on_main_thread(menu::about).map_err(|e| e.to_string())
}

/// The key becomes a file name, so only known documents are accepted.
fn persist_file(app: &App, key: &str) -> Res<PathBuf> {
    if !["bookmarks", "transfer-history", "dismissedMessages", "layouts", "desk-pins"].contains(&key) {
        return Err(format!("Unknown persistence key: {key:?}"));
    }
    Ok(app.data_dir.join(format!("{key}.json")))
}

#[tauri::command]
fn persist_get(app: State<App>, key: String) -> Res<Option<Value>> {
    let file = persist_file(&app, &key)?;
    Ok(std::fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()))
}

#[tauri::command]
fn persist_set(app: State<App>, key: String, data: Value) -> Res<()> {
    let file = persist_file(&app, &key)?;
    let text = data.to_string();
    if text.len() > 2 * 1024 * 1024 {
        return Err("Persisted value too large".into());
    }
    settings::write_atomic(&file, &text)
}

#[tauri::command]
async fn diagnostics(app: State<'_, App>) -> Res<Value> {
    Ok(collect_diagnostics(&app).await)
}

async fn collect_diagnostics(app: &App) -> Value {
    let version = app.adb.exec(None, &["version"]).await;
    let source = if std::env::var_os("DROIDWIRE_ADB").is_some() { "override" } else { "bundled" };
    let macos = objc2_foundation::NSProcessInfo::processInfo().operatingSystemVersionString().to_string();
    json!({
        "app": { "version": updates::CURRENT, "packaged": !cfg!(debug_assertions), "electron": "none (Tauri)", "arch": std::env::consts::ARCH, "macos": macos },
        "adb": {
            "path": app.adb.bin, "source": source,
            "version": version.as_ref().ok().and_then(|v| v.lines().next()),
            "error": version.as_ref().err(),
        },
        "mtp": { "available": false, "error": null, "addon": null, "excluded": true },
        "thumbnails": { "native": app.previews.helper, "ffmpeg": app.previews.ffmpeg },
    })
}

/// For a bug report. The adb path is left out: it can contain the user's name.
fn diagnostics_text(d: &Value) -> String {
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    let error = d["adb"]["error"].as_str().map(|e| format!(" - {e}")).unwrap_or_default();
    [
        format!("Droidwire {} (Rust), {}, macOS {}", text(&d["app"]["version"]), text(&d["app"]["arch"]), text(&d["app"]["macos"])),
        format!("adb: {} [{}]{error}", d["adb"]["version"].as_str().unwrap_or("NOT RUNNING"), text(&d["adb"]["source"])),
        format!(
            "video thumbnails: native {}, ffmpeg {}",
            if d["thumbnails"]["native"].is_null() { "no" } else { "yes" },
            if d["thumbnails"]["ffmpeg"].is_null() { "no (optional)" } else { "yes" }
        ),
    ]
    .join("\n")
}

fn reveal_main(app: &AppHandle) {
    panel::hide(app);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

#[tauri::command]
fn show_main_window(app: AppHandle) -> Res<()> {
    let handle = app.clone();
    app.run_on_main_thread(move || reveal_main(&handle)).map_err(|e| e.to_string())
}

/// Cmd+N: the page sees the keys before the menu does.
#[tauri::command]
async fn new_window(app: AppHandle) -> Res<()> {
    let (tx, rx) = oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || drop(tx.send(menu::new_window(&handle)))).map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

#[tauri::command]
fn hide_window(app: AppHandle, window: WebviewWindow) -> Res<()> {
    if window.label() != panel::LABEL {
        return window.hide().map_err(|e| e.to_string());
    }
    let handle = app.clone();
    app.run_on_main_thread(move || panel::hide(&handle)).map_err(|e| e.to_string())
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0)
}

#[cfg(feature = "harness")]
mod harness {
    use super::*;
    use tauri_nspanel::ManagerExt;

    /// A picture of our own page, drawn by WebKit itself, so it needs no screen recording permission.
    #[tauri::command]
    pub fn harness_shot(window: tauri::WebviewWindow, name: String) -> Res<()> {
        use objc2::{msg_send, runtime::AnyObject};
        let dir = std::path::PathBuf::from(std::env::var("HARNESS_SHOTS").map_err(|_| "HARNESS_SHOTS is not set")?);
        let file = crate::parse::join_inside(&dir, &name)?;
        window
            .with_webview(move |w| {
                let done = block2::RcBlock::new(move |image: *mut AnyObject, _error: *mut AnyObject| {
                    if image.is_null() {
                        return;
                    }
                    // SAFETY: a live NSImage on the main thread; the data is copied before this returns
                    let data: Option<objc2::rc::Retained<objc2_foundation::NSData>> = unsafe { msg_send![&*image, TIFFRepresentation] };
                    if let Some(d) = data {
                        let _ = std::fs::write(&file, d.to_vec());
                    }
                });
                // SAFETY: inner() is the WKWebView of this window, and this closure runs on the main thread
                unsafe {
                    let view = &*(w.inner() as *const AnyObject);
                    let _: () = msg_send![view, takeSnapshotWithConfiguration: std::ptr::null::<AnyObject>(), completionHandler: &*done];
                }
            })
            .map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn harness_log(line: String) {
        println!("HARNESS {line}");
    }

    #[tauri::command]
    pub async fn harness_panel(app: AppHandle, toggle: bool) -> Res<Value> {
        let (tx, rx) = oneshot::channel();
        let handle = app.clone();
        app.run_on_main_thread(move || {
            if toggle {
                panel::toggle(&handle, handle.tray_by_id("droidwire").and_then(|t| t.rect().ok().flatten()));
            }
            let mtm = objc2::MainThreadMarker::new();
            let _ = tx.send(json!({
                "visible": handle.get_webview_panel(panel::LABEL).map(|p| p.is_visible()).unwrap_or(false),
                "appActive": mtm.map(|m| objc2_app_kit::NSApplication::sharedApplication(m).isActive()),
                "frontIsUs": objc2_app_kit::NSWorkspace::sharedWorkspace().frontmostApplication().map(|a| a.processIdentifier() == std::process::id() as i32),
                "trayRect": handle.tray_by_id("droidwire").and_then(|t| t.rect().ok().flatten()).map(|r| format!("{r:?}")),
                "panelPos": handle.get_webview_window(panel::LABEL).and_then(|w| w.outer_position().ok()).map(|p| (p.x, p.y)),
            }));
        })
        .map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())
    }

    /// Runs a line in the taskbar or its menu; it answers through harness_log.
    #[tauri::command]
    pub fn harness_eval(app: AppHandle, label: String, js: String) -> Res<()> {
        app.get_webview_window(&label).ok_or("no such window")?.eval(js).map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub async fn harness_desk(app: AppHandle) -> Res<Value> {
        let (tx, rx) = oneshot::channel();
        let handle = app.clone();
        app.run_on_main_thread(move || drop(tx.send(desk::inspect(&handle)))).map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub async fn harness_bar(app: AppHandle, press: Option<usize>) -> Res<Value> {
        let (tx, rx) = oneshot::channel();
        let pid = app.state::<App>().mirror.pid();
        app.run_on_main_thread(move || drop(tx.send(bar::inspect(pid, press)))).map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())
    }

    pub fn load(window: &tauri::Webview) {
        let var = format!("DROIDWIRE_HARNESS_{}", window.label().to_uppercase());
        if let Some(script) = std::env::var_os(var).and_then(|p| std::fs::read_to_string(p).ok()) {
            let _ = window.eval(&script);
        }
    }
}

#[cfg(feature = "harness")]
fn handler() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        get_devices, set_device, eject_device, uneject_all, set_connection_type, get_connection_type, adb_pair, adb_connect, qr_pair_start, qr_pair_stop, device_info, list_files, storage, dir_size, queue_snapshot,
        queue_download, queue_upload, pull_file, install_apk, battery_detail, device_detail, storage_detail, list_apps, app_faces, phone_action, launch_app, capabilities, mirror_status, mirror_start, mirror_stop, mirror_nav, mirror_record, delete_local_file, delete_file, rename_file, move_file, copy_file, mkdir, find_files,
        stat_file, du_children, queue_cancel, queue_pause, queue_resume, queue_reorder, queue_dismiss, queue_retry, jobs_list, jobs_status, jobs_restart, jobs_recheck, jobs_dismiss, preview_file, video_thumb, edit_open, start_drag, drag_store,
        drag_retrieve, local_conflict_check, show_in_finder, open_downloads, get_download_dir, set_download_dir, pick_download_dir, pick_files, photos, chat_files, auto_import, phone_windows, window_open, window_close, window_focus, window_on_desktop, window_places, desk_state, desk_do, desk_menu, photo_thumb, large_files, mac_copies, remove_copied, trash_put, trash_list, trash_restore, trash_delete, notices, now_playing, call_state, call_action, contacts, clip_phone, clip_to_mac, clip_to_phone, clip_sync, screenshot, get_settings, set_settings, notify, check_update_silent, open_release_page, get_licenses, show_about, persist_get, persist_set,
        diagnostics, show_main_window, new_window, hide_window, quit_app, harness::harness_log, harness::harness_shot, harness::harness_panel, harness::harness_eval, harness::harness_desk, harness::harness_bar
    ]
}

#[cfg(not(feature = "harness"))]
fn handler() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        get_devices, set_device, eject_device, uneject_all, set_connection_type, get_connection_type, adb_pair, adb_connect, qr_pair_start, qr_pair_stop, device_info, list_files, storage, dir_size, queue_snapshot,
        queue_download, queue_upload, pull_file, install_apk, battery_detail, device_detail, storage_detail, list_apps, app_faces, phone_action, launch_app, capabilities, mirror_status, mirror_start, mirror_stop, mirror_nav, mirror_record, delete_local_file, delete_file, rename_file, move_file, copy_file, mkdir, find_files,
        stat_file, du_children, queue_cancel, queue_pause, queue_resume, queue_reorder, queue_dismiss, queue_retry, jobs_list, jobs_status, jobs_restart, jobs_recheck, jobs_dismiss, preview_file, video_thumb, edit_open, start_drag, drag_store,
        drag_retrieve, local_conflict_check, show_in_finder, open_downloads, get_download_dir, set_download_dir, pick_download_dir, pick_files, photos, chat_files, auto_import, phone_windows, window_open, window_close, window_focus, window_on_desktop, window_places, desk_state, desk_do, desk_menu, photo_thumb, large_files, mac_copies, remove_copied, trash_put, trash_list, trash_restore, trash_delete, notices, now_playing, call_state, call_action, contacts, clip_phone, clip_to_mac, clip_to_phone, clip_sync, screenshot, get_settings, set_settings, notify, check_update_silent, open_release_page, get_licenses, show_about, persist_get, persist_set,
        diagnostics, show_main_window, new_window, hide_window, quit_app
    ]
}

pub fn run() {
    let builder = tauri::Builder::default().plugin(tauri_nspanel::init()).invoke_handler(handler());
    #[cfg(feature = "harness")]
    let builder = builder.on_page_load(|webview, payload| {
        if payload.event() == tauri::webview::PageLoadEvent::Finished {
            harness::load(webview);
        }
    });
    builder
        .setup(|app| {
            let adb = Arc::new(Adb::new(adb::find_adb(app.path().resource_dir().ok())));
            let handle = app.handle().clone();
            let data_dir = app.path().app_data_dir()?;
            import::first_launch(&data_dir);
            let queue = Queue::new(
                adb.clone(),
                store::Store::open(&data_dir.join("jobs")),
                Box::new(move |event| {
                    let _ = match event {
                        Event::Snapshot(views) => handle.emit("transfer-queue", views),
                        Event::Progress(view) => handle.emit("transfer-progress", view),
                        Event::Jobs => handle.emit("jobs-changed", ()),
                    };
                }),
            );
            queue.check_new.store(Settings::read(&data_dir).verifies_transfers(), std::sync::atomic::Ordering::SeqCst);
            let jobs = queue.store.status(queue.recover());
            // macOS may ask the user about the Downloads folder here, and holds the call until they answer
            let sweeper = queue.clone();
            let dir = data_dir.clone();
            std::thread::spawn(move || downloads_dir(&dir).map(|dir| sweeper.sweep_orphans(&dir)));
            let previews = Previews::new(adb.clone(), app.path().resource_dir().ok());
            let handle = app.handle().clone();
            let edits = edit::Edits::new(adb.clone(), queue.clone(), Arc::new(move |event| drop(handle.emit("edit-event", event))));
            let handle = app.handle().clone();
            let wireless = Wireless::new(adb.clone(), Box::new(move |event| drop(handle.emit("wireless-event", event))));
            let handle = app.handle().clone();
            let publish = Box::new(move |event: mirror::Event| match event {
                mirror::Event::Changed(status, pid) => {
                    let _ = handle.emit("mirror-status", status);
                    if let Some((session, pid)) = status.running().zip(pid) {
                        bar::follow(handle.clone(), session.into(), pid);
                    }
                }
                // The Mirror page is usually not in view by now
                mirror::Event::Recorded(result) => drop(tauri::async_runtime::spawn(notify::send("Phone recording".into(), result.into()))),
            });
            let clip = clip::Clip::new(adb.clone(), Arc::new(clip::Mac));
            let mirror = mirror::Mirror::new(adb.clone(), mirror::find_helper(app.path().resource_dir().ok()), publish);
            let handle = app.handle().clone();
            let windows = windows::Windows::new(
                adb.clone(),
                mirror.clone(),
                Box::new(move |news| {
                    let _ = match news {
                        windows::News::Desktop(d) => {
                            desk::start(handle.clone(), d);
                            Ok(())
                        }
                        windows::News::Changed(all) => handle.emit("phone-windows", all),
                        windows::News::Failed(why) => handle.emit("phone-window-failed", why),
                    };
                }),
            );
            let connection = Mutex::new("adb".to_string());
            app.manage(App { adb, queue, jobs, previews, edits, wireless, mirror, windows, desk: Default::default(), clip, importing: Default::default(), connection, data_dir, updates: Default::default(), drag: Mutex::default(), drag_dirs: Mutex::default() });
            panel::setup(app.handle())?;
            menu::setup(app.handle())?;
            notify::setup();
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps the menu bar icon working. Extra windows really close.
            if let WindowEvent::CloseRequested { api, .. } = event {
                if !window.label().starts_with("main-") {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("could not start Droidwire")
        .run(|app, event| match event {
            RunEvent::Reopen { .. } => reveal_main(app),
            RunEvent::Exit => {
                if let Some(state) = app.try_state::<App>() {
                    state.wireless.stop_qr();
                    state.windows.shutdown();
                    state.mirror.shutdown();
                    state.queue.shutdown();
                    for dir in state.drag_dirs.lock().unwrap().drain(..) {
                        let _ = std::fs::remove_dir_all(dir);
                    }
                }
            }
            _ => {}
        });
}
