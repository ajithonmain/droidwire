//! What the screens show without opening a file: images, sound, text, and a still from a video.
//! Results are self-contained (data URLs or text); the screens never see a path.

use crate::adb::Adb;
use crate::parse::{guess_mime, sh_quote};
use base64::Engine;
use serde::Serialize;
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Command;
use tokio::sync::{oneshot, OnceCell, Semaphore};

const TEXT_BYTES: u64 = 64 * 1024;
/// The screens do not ask above 25 MB; this only stops a mistake from filling memory.
const MAX_BYTES: u64 = 32 * 1024 * 1024;
/// Quick Look can hang on a damaged file.
const TOOL_LIMIT: Duration = Duration::from_secs(if cfg!(test) { 4 } else { 20 });
const BLOCK: u64 = 65536;
const OPEN_ENDED_CAP: u64 = 4 * 1024 * 1024;
const MAX_STREAMS: usize = 256;
const MAX_THUMBS: usize = 500;

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Preview {
    Image {
        #[serde(rename = "dataUrl")]
        data_url: String,
    },
    Audio {
        #[serde(rename = "dataUrl")]
        data_url: String,
    },
    Text { text: String, truncated: bool },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Thumb {
    data_url: String,
    /// EXIF orientation the page still has to apply; 1 means none.
    turn: u16,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Kind {
    Image,
    /// Converted with macOS tools, which also shrink it.
    Convert,
    Pdf,
    Audio,
    Text,
}

fn kind_of(name: &str) -> Option<Kind> {
    match guess_mime(name) {
        "image/heic" | "image/heif" | "image/tiff" => Some(Kind::Convert),
        "application/pdf" => Some(Kind::Pdf),
        "application/json" | "application/xml" | "application/javascript" | "application/x-sh" => Some(Kind::Text),
        m if m.starts_with("image/") => Some(Kind::Image),
        m if m.starts_with("audio/") => Some(Kind::Audio),
        m if m.starts_with("text/") => Some(Kind::Text),
        _ => None,
    }
}

/// A new private folder, removed with everything in it when dropped.
pub struct Scratch(pub PathBuf);

impl Scratch {
    pub fn new(what: &str) -> Result<Self, String> {
        static N: AtomicU32 = AtomicU32::new(0);
        let stamp = crate::store::now_ms();
        let name = format!("droidwire-{what}-{}-{stamp}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed));
        let dir = std::env::temp_dir().join(name);
        std::fs::create_dir(&dir).map_err(|e| e.to_string())?;
        Ok(Scratch(dir))
    }

    /// Hands the folder over: it stays until someone else removes it.
    pub fn keep(mut self) -> PathBuf {
        std::mem::take(&mut self.0)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        if !self.0.as_os_str().is_empty() {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

fn data_url(mime: &str, bytes: &[u8]) -> String {
    format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// None when the head of the file looks binary.
fn text_preview(file: &Path, size: u64) -> Option<Preview> {
    let mut head = Vec::new();
    std::fs::File::open(file).ok()?.take(TEXT_BYTES).read_to_end(&mut head).ok()?;
    if head.contains(&0) {
        return None;
    }
    Some(Preview::Text { text: String::from_utf8_lossy(&head).into_owned(), truncated: size > head.len() as u64 })
}

pub struct Previews {
    adb: Arc<Adb>,
    /// AVFoundation helper shipped with the app.
    pub helper: Option<PathBuf>,
    /// Optional: an installed ffmpeg covers formats AVFoundation cannot decode (WebM, MKV, AVI).
    pub ffmpeg: Option<PathBuf>,
    slots: Semaphore,
    server: OnceCell<Arc<Server>>,
    /// In memory only, so stills of personal videos are not left on the disk.
    thumbs: Mutex<HashMap<(String, String, u64), String>>,
}

impl Previews {
    pub fn new(adb: Arc<Adb>, resources: Option<PathBuf>) -> Self {
        let first = |paths: Vec<PathBuf>| paths.into_iter().find(|p| p.exists());
        Previews {
            adb,
            helper: first(resources.map(|r| r.join("droidwire-thumb")).into_iter().collect()),
            ffmpeg: first(vec!["/opt/homebrew/bin/ffmpeg".into(), "/usr/local/bin/ffmpeg".into()]),
            slots: Semaphore::new(2),
            server: OnceCell::new(),
            thumbs: Mutex::default(),
        }
    }

    /// True when the tool succeeded and wrote `out`.
    async fn tool(&self, cmd: Command, out: &Path) -> bool {
        let (_keep, mut never) = oneshot::channel();
        let run = tokio::time::timeout(TOOL_LIMIT, self.adb.run_child(cmd, &mut never, || {})).await;
        matches!(run, Ok(Ok(None))) && std::fs::metadata(out).is_ok_and(|m| m.len() > 0)
    }

    pub async fn file(&self, serial: &str, remote: &str, name: &str) -> Option<Preview> {
        let kind = kind_of(name)?;
        let (size, _) = self.adb.stat_file(serial, remote).await.ok()??;
        if size == 0 || size > MAX_BYTES {
            return None;
        }
        let dir = Scratch::new("preview").ok()?;
        // Only the ending matters to the tools, and any phone name is then safe here
        let local = dir.0.join(format!("file.{}", name.rsplit('.').next()?));
        let (_keep, mut never) = oneshot::channel();
        self.adb.pull(serial, remote, &local, &mut never, |_| {}).await.ok()?;
        self.build(&local, kind, name).await
    }

    async fn build(&self, local: &Path, kind: Kind, name: &str) -> Option<Preview> {
        let size = std::fs::metadata(local).ok()?.len();
        if size == 0 {
            return None;
        }
        match kind {
            Kind::Text => text_preview(local, size),
            Kind::Image => Some(Preview::Image { data_url: data_url(guess_mime(name), &std::fs::read(local).ok()?) }),
            Kind::Audio => Some(Preview::Audio { data_url: data_url(guess_mime(name), &std::fs::read(local).ok()?) }),
            Kind::Convert => {
                let out = local.with_file_name("preview.jpg");
                let mut cmd = Command::new("/usr/bin/sips");
                cmd.args(["-s", "format", "jpeg", "--resampleHeightWidthMax", "1200"]).arg(local).arg("--out").arg(&out);
                self.tool(cmd, &out).await.then_some(())?;
                Some(Preview::Image { data_url: data_url("image/jpeg", &std::fs::read(out).ok()?) })
            }
            Kind::Pdf => {
                // Quick Look names its picture after the file
                let out = PathBuf::from(format!("{}.png", local.display()));
                let mut cmd = Command::new("/usr/bin/qlmanage");
                cmd.args(["-t", "-s", "600", "-o"]).arg(local.parent()?).arg(local);
                self.tool(cmd, &out).await.then_some(())?;
                Some(Preview::Image { data_url: data_url("image/png", &std::fs::read(out).ok()?) })
            }
        }
    }

    /// A small picture of a photo. The one inside the file when there is one, so only its first part is read.
    pub async fn photo(&self, serial: &str, remote: &str, name: &str, size: u64) -> Option<Thumb> {
        if matches!(guess_mime(name), "image/jpeg") {
            let head = crate::suite::jpeg_head(&self.adb, serial, remote).await.ok()?;
            if let Some((picture, turn)) = crate::suite::embedded_thumb(&head) {
                return Some(Thumb { data_url: data_url("image/jpeg", picture), turn });
            }
        }
        if size == 0 || size > MAX_BYTES || !guess_mime(name).starts_with("image/") {
            return None;
        }
        let dir = Scratch::new("photo").ok()?;
        let local = dir.0.join(format!("file.{}", name.rsplit('.').next()?));
        let (_keep, mut never) = oneshot::channel();
        self.adb.pull(serial, remote, &local, &mut never, |_| {}).await.ok()?;
        let out = dir.0.join("small.jpg");
        let mut cmd = Command::new("/usr/bin/sips");
        cmd.args(["-s", "format", "jpeg", "--resampleHeightWidthMax", "360"]).arg(&local).arg("--out").arg(&out);
        self.tool(cmd, &out).await.then_some(())?;
        // sips keeps the orientation in the file, and the page follows it
        Some(Thumb { data_url: data_url("image/jpeg", &std::fs::read(out).ok()?), turn: 1 })
    }

    /// A still from a video, reading only the parts of the file that are needed.
    pub async fn video(&self, serial: &str, remote: &str, size: u64) -> Option<String> {
        if size == 0 || (self.helper.is_none() && self.ffmpeg.is_none()) {
            return None;
        }
        let key = (serial.to_string(), remote.to_string(), size);
        if let Some(done) = self.thumbs.lock().unwrap().get(&key) {
            return Some(done.clone());
        }
        let _slot = self.slots.acquire().await.ok()?;
        let server = self.server.get_or_try_init(|| Server::start(self.adb.clone())).await.ok()?;
        let url = server.register(Source { serial: serial.into(), remote: remote.into(), size })?;
        let dir = Scratch::new("thumb").ok()?;
        let out = dir.0.join("still.jpg");
        let mut made = false;
        if let Some(helper) = &self.helper {
            let mut cmd = Command::new(helper);
            cmd.arg(&url).arg(&out).arg("320");
            made = self.tool(cmd, &out).await;
        }
        if let (false, Some(ffmpeg)) = (made, &self.ffmpeg) {
            let mut cmd = Command::new(ffmpeg);
            // The whitelist stops a crafted "video" (a playlist) from reading local files or other hosts
            cmd.args(["-nostdin", "-y", "-v", "error", "-protocol_whitelist", "http,tcp", "-i", &url]);
            cmd.args(["-frames:v", "1", "-vf", "scale=320:-2"]).arg(&out);
            made = self.tool(cmd, &out).await;
        }
        server.forget(&url);
        let still = data_url("image/jpeg", &made.then(|| std::fs::read(&out).ok())??);
        let mut thumbs = self.thumbs.lock().unwrap();
        if thumbs.len() >= MAX_THUMBS {
            thumbs.clear();
        }
        thumbs.insert(key, still.clone());
        Some(still)
    }
}

// --- range server --------------------------------------------------------------------
// The thumbnail tools need random access to a file on the phone. Any program on this Mac, and through DNS rebinding any web
// page, can reach the port, so it must not become a way to read files: each address has an unguessable token tied to
// one file and is forgotten after use, the Host header must be the exact address we listen on, and only GET is served.

#[derive(Clone)]
struct Source {
    serial: String,
    remote: String,
    size: u64,
}

struct Server {
    adb: Arc<Adb>,
    port: u16,
    sources: Mutex<Vec<(String, Source)>>,
}

/// None is a range we cannot serve (HTTP 416). Otherwise first byte, last byte, and whether it is a part.
fn parse_range(header: Option<&str>, size: u64) -> Option<(u64, u64, bool)> {
    let last = size.checked_sub(1)?;
    let Some(header) = header else { return Some((0, last, false)) };
    let (from, to) = header.strip_prefix("bytes=")?.split_once('-')?;
    let number = |s: &str| if s.is_empty() { Some(None) } else { s.bytes().all(|b| b.is_ascii_digit()).then(|| s.parse().ok()).flatten().map(Some) };
    let (start, end) = match (number(from)?, number(to)?) {
        (None, None) => return None,
        (None, Some(tail)) => (size.saturating_sub(tail), last),
        // Tools probe with open-ended requests and never need much
        (Some(start), None) => (start, last.min(OPEN_ENDED_CAP.saturating_add(start) - 1)),
        (Some(start), Some(end)) => (start, last.min(end)),
    };
    (start <= end).then_some((start, end, true))
}

impl Server {
    async fn start(adb: Arc<Adb>) -> std::io::Result<Arc<Self>> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let server = Arc::new(Server { adb, port: listener.local_addr()?.port(), sources: Mutex::default() });
        let accepting = server.clone();
        tauri::async_runtime::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let server = accepting.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = server.answer(stream).await;
                });
            }
        });
        Ok(server)
    }

    fn register(&self, source: Source) -> Option<String> {
        let mut raw = [0u8; 16];
        std::fs::File::open("/dev/urandom").ok()?.read_exact(&mut raw).ok()?;
        let token: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        let url = format!("http://127.0.0.1:{}/v/{token}", self.port);
        let mut sources = self.sources.lock().unwrap();
        if sources.len() >= MAX_STREAMS {
            sources.remove(0);
        }
        sources.push((token, source));
        Some(url)
    }

    fn forget(&self, url: &str) {
        self.sources.lock().unwrap().retain(|(token, _)| !url.ends_with(token.as_str()));
    }

    /// One request per connection.
    async fn answer(&self, mut stream: TcpStream) -> std::io::Result<()> {
        let mut head = Vec::new();
        let read = async {
            while !head.windows(4).any(|w| w == b"\r\n\r\n") && head.len() < 16 * 1024 {
                if stream.read_buf(&mut head).await? == 0 {
                    break;
                }
            }
            std::io::Result::Ok(())
        };
        tokio::time::timeout(Duration::from_secs(5), read).await??;
        let head = String::from_utf8_lossy(&head).into_owned();
        let mut lines = head.split("\r\n");
        let mut request = lines.next().unwrap_or_default().split(' ');
        let headers: Vec<_> = lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.to_ascii_lowercase(), v.trim())).collect();
        let header = |name: &str| headers.iter().find(|(k, _)| k == name).map(|(_, v)| *v);
        let (method, path) = (request.next(), request.next().unwrap_or_default());
        let found = if method != Some("GET") || header("host") != Some(format!("127.0.0.1:{}", self.port).as_str()) {
            Err("403 Forbidden")
        } else {
            let token = path.strip_prefix("/v/");
            let source = self.sources.lock().unwrap().iter().find(|(t, _)| Some(t.as_str()) == token).map(|(_, s)| s.clone());
            source.ok_or("404 Not Found").and_then(|s| {
                parse_range(header("range"), s.size).map(|r| (s, r)).ok_or("416 Range Not Satisfiable")
            })
        };
        let (source, (start, end, partial)) = match found {
            Ok(ok) => ok,
            Err(status) => return stream.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await,
        };
        let length = end - start + 1;
        let status = if partial { format!("206 Partial Content\r\nContent-Range: bytes {start}-{end}/{}", source.size) } else { "200 OK".into() };
        let reply = format!("HTTP/1.1 {status}\r\nAccept-Ranges: bytes\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n");
        stream.write_all(reply.as_bytes()).await?;

        let (first, skip) = (start / BLOCK, start % BLOCK);
        let count = (skip + length).div_ceil(BLOCK);
        let file = sh_quote(&source.remote).map_err(std::io::Error::other)?;
        let mut child = Command::new(&self.adb.bin)
            .args(["-s", &source.serial, "exec-out", &format!("dd if={file} bs={BLOCK} skip={first} count={count} 2>/dev/null")])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let mut out = child.stdout.take().ok_or_else(|| std::io::Error::other("no output"))?;
        tokio::io::copy(&mut (&mut out).take(skip), &mut tokio::io::sink()).await?;
        // Ends early when the tool has seen enough and hangs up; dropping the child then stops adb
        tokio::io::copy(&mut out.take(length), &mut stream).await?;
        stream.shutdown().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block<T>(f: impl std::future::Future<Output = T>) -> T {
        tauri::async_runtime::block_on(f)
    }

    /// `adb` here runs the phone command on this Mac: exec-out for the server, shell for stat, pull as a copy.
    fn rig() -> (Previews, Scratch) {
        use std::os::unix::fs::PermissionsExt;
        let dir = Scratch::new("test").unwrap();
        let bin = dir.0.join("adb");
        let script = "#!/bin/sh\nshift 2\nstat() { /usr/bin/stat -f 'regular file|%z|%m' \"$3\"; }\ncase \"$1\" in\nexec-out|shell) eval \"$2\";;\npull) cp \"$2\" \"$3\";;\nesac\n";
        std::fs::write(&bin, script).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let resources = Path::new(env!("CARGO_MANIFEST_DIR")).join("../resources");
        (Previews::new(Arc::new(Adb::new(bin)), Some(resources)), dir)
    }

    fn preview(name: &str, content: &[u8]) -> Option<Preview> {
        let (p, dir) = rig();
        let file = dir.0.join(name);
        std::fs::write(&file, content).unwrap();
        block(p.file("P", file.to_str().unwrap(), name))
    }

    #[test]
    fn text_images_sound_and_what_has_no_preview() {
        assert_eq!(preview("it's.txt", "hello\nwörld".as_bytes()), Some(Preview::Text { text: "hello\nwörld".into(), truncated: false }));
        let Some(Preview::Text { text, truncated }) = preview("big.log", &[b'a'; 70_000]) else { panic!() };
        assert_eq!((text.len() as u64, truncated), (TEXT_BYTES, true));
        assert_eq!(preview("fake.txt", b"PK\0\x03"), None);
        assert_eq!(preview("a.png", b"PNGDATA"), Some(Preview::Image { data_url: "data:image/png;base64,UE5HREFUQQ==".into() }));
        assert!(matches!(preview("a.mp3", b"ID3"), Some(Preview::Audio { data_url }) if data_url.starts_with("data:audio/mpeg;")));
        for (name, content) in [("empty.txt", ""), ("x.apk", "abc"), ("broken.heic", "abc"), ("broken.pdf", "abc")] {
            assert_eq!(preview(name, content.as_bytes()), None, "{name}");
        }
        let json = serde_json::to_string(&preview("a.png", b"x")).unwrap();
        assert!(json.starts_with(r#"{"kind":"image","dataUrl":"data:"#), "{json}");
    }

    #[test]
    fn a_real_tiff_and_pdf_become_pictures() {
        let icon = Path::new(env!("CARGO_MANIFEST_DIR")).join("../icons/icon.png");
        let dir = Scratch::new("convert").unwrap();
        for format in ["tiff", "pdf"] {
            let out = dir.0.join(format!("made.{format}"));
            let made = std::process::Command::new("/usr/bin/sips").args(["-s", "format", format]).arg(&icon).arg("--out").arg(&out).output();
            assert!(made.unwrap().status.success());
            let shown = preview(&format!("a b.{format}"), &std::fs::read(&out).unwrap());
            assert!(matches!(shown, Some(Preview::Image { data_url }) if data_url.len() > 1000), "{format}");
        }
    }

    #[test]
    fn ranges() {
        assert_eq!(parse_range(None, 10), Some((0, 9, false)));
        assert_eq!(parse_range(Some("bytes=2-5"), 10), Some((2, 5, true)));
        assert_eq!(parse_range(Some("bytes=2-50"), 10), Some((2, 9, true)));
        assert_eq!(parse_range(Some("bytes=-3"), 10), Some((7, 9, true)));
        assert_eq!(parse_range(Some("bytes=0-"), 1 << 30), Some((0, OPEN_ENDED_CAP - 1, true)));
        for bad in ["bytes=10-", "bytes=5-2", "bytes=-", "bytes=a-b", "bytes=+1-2", "lines=1-2", "bytes=18446744073709551615-"] {
            assert_eq!(parse_range(Some(bad), 10), None, "{bad}");
        }
        assert_eq!(parse_range(None, 0), None);
    }

    #[test]
    fn the_range_server_serves_only_its_own_addresses() {
        let (p, dir) = rig();
        let content: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let file = dir.0.join("it's.mp4");
        std::fs::write(&file, &content).unwrap();
        block(async {
            let server = Server::start(p.adb.clone()).await.unwrap();
            let url = server.register(Source { serial: "P".into(), remote: file.to_str().unwrap().into(), size: 200_000 }).unwrap();
            let path = url.split_once("/v/").unwrap().1.to_string();
            let host = format!("127.0.0.1:{}", server.port);
            let ask = |line: String| async move {
                let mut s = TcpStream::connect(("127.0.0.1", server_port(&line))).await.unwrap();
                s.write_all(line.split_once('|').unwrap().1.as_bytes()).await.unwrap();
                let mut all = Vec::new();
                s.read_to_end(&mut all).await.unwrap();
                let at = all.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
                (String::from_utf8_lossy(&all[9..12]).into_owned(), all[at + 4..].to_vec())
            };
            fn server_port(line: &str) -> u16 {
                line.split_once('|').unwrap().0.parse().unwrap()
            }
            let get = |method: &str, path: &str, host: &str, extra: &str| ask(format!("{}|{method} /v/{path} HTTP/1.1\r\nHost: {host}\r\n{extra}\r\n", server.port));
            let (status, body) = get("GET", &path, &host, "Range: bytes=65000-140000\r\n").await;
            assert_eq!((status.as_str(), body == content[65000..=140000]), ("206", true));
            assert!(get("GET", &path, &host, "").await.1 == content);
            assert_eq!(get("GET", &path, "evil.example", "").await.0, "403");
            assert_eq!(get("POST", &path, &host, "").await.0, "403");
            assert_eq!(get("GET", &path[1..], &host, "").await.0, "404");
            assert_eq!(get("GET", &path, &host, "Range: bytes=200000-\r\n").await.0, "416");
            server.forget(&url);
            assert_eq!(get("GET", &path, &host, "").await.0, "404");
        });
    }
}
