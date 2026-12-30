//! Pairing and connecting over Wi-Fi (Android 11+), and finding a known phone again after its Wi-Fi drops.
//!
//! The bundled adb is built without mDNS, so phones are discovered with macOS's own /usr/bin/dns-sd.

use crate::adb::Adb;
use crate::parse::{transport_rank, DeviceRow};
use serde::Serialize;
use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::async_runtime::JoinHandle;

const PAIRING: &str = "_adb-tls-pairing";
const CONNECT: &str = "_adb-tls-connect";
const BROWSE: Duration = Duration::from_millis(2500);
const LOOKUP: Duration = Duration::from_secs(2);
const RESTORE_EVERY: Duration = Duration::from_secs(8);
/// A noisy or hostile network must not make us start an unbounded number of lookups.
const MAX_INSTANCES: usize = 8;

#[derive(Serialize)]
pub struct Outcome {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct WirelessEvent {
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// How long QR pairing waits for each side.
#[derive(Clone, Copy)]
struct Patience {
    scan: Duration,
    connect: Duration,
    pause: Duration,
}

#[derive(Default)]
struct Restoring {
    busy: bool,
    last: Option<Instant>,
}

pub struct Wireless {
    adb: Arc<Adb>,
    dns_sd: PathBuf,
    emit: Box<dyn Fn(WirelessEvent) + Send + Sync>,
    patience: Patience,
    /// IP address to hardware serial, for phones the user connected to in this session.
    known: Mutex<HashMap<String, String>>,
    session: Mutex<Option<JoinHandle<()>>>,
    restoring: Mutex<Restoring>,
}

// --- reading what adb and dns-sd print ----------------------------------------------------

fn host_port(value: &str) -> Result<&str, String> {
    let v = value.trim();
    let (host, port) = v.rsplit_once(':').unwrap_or(("", ""));
    let host_ok = host.len() <= 253
        && host.starts_with(|c: char| c.is_ascii_alphanumeric())
        && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
    if !host_ok || port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Enter the address as IP:port, e.g. 192.168.1.20:37099".into());
    }
    match port.parse::<u16>() {
        Ok(1..) => Ok(v),
        _ => Err("Port must be between 1 and 65535".into()),
    }
}

fn pairing_code(value: &str) -> Result<&str, String> {
    let v = value.trim();
    match v.len() == 6 && v.bytes().all(|b| b.is_ascii_digit()) {
        true => Ok(v),
        false => Err("The pairing code is 6 digits".into()),
    }
}

fn is_pair_success(output: &str) -> bool {
    output.to_lowercase().contains("successfully paired")
}

/// "connected to x" and "already connected to x" succeed. adb can exit 0 after "failed to connect".
fn is_connect_success(output: &str) -> bool {
    let o = output.to_lowercase();
    o.contains("connected to") && !["failed", "cannot", "unable"].iter().any(|w| o.contains(w))
}

/// The phone's own service name, which a successful pairing reports as `[guid=adb-<serial>-<suffix>]`.
fn paired_guid(output: &str) -> Option<&str> {
    let guid = output.split_once("[guid=")?.1.split_once(']')?.0;
    (!guid.is_empty()).then_some(guid)
}

/// Instance names from `dns-sd -B`, only the ones being announced, each once.
fn parse_browse(output: &str, service: &str) -> Vec<String> {
    let marker = format!("{service}._tcp.");
    let mut names: Vec<String> = Vec::new();
    for line in output.lines().filter(|l| l.split_whitespace().nth(1) == Some("Add")) {
        let Some(name) = line.split_once(&marker).map(|(_, n)| n.trim()) else { continue };
        if !name.is_empty() && !names.iter().any(|n| n == name) {
            names.push(name.into());
        }
    }
    names
}

/// Host and port from `dns-sd -L`: "... can be reached at host.local.:port (interface N)".
fn parse_lookup(output: &str) -> Option<(String, u16)> {
    let rest = output.split_once("can be reached at")?.1;
    let (host, port) = rest.split_whitespace().next()?.rsplit_once(':')?;
    Some((host.into(), port.parse().ok()?))
}

/// First usable IPv4 address from `dns-sd -G v4`.
fn parse_address(output: &str) -> Option<String> {
    let added = output.lines().filter(|l| l.split_whitespace().nth(1) == Some("Add"));
    let mut found = added.flat_map(str::split_whitespace).filter_map(|w| w.parse::<std::net::Ipv4Addr>().ok());
    found.find(|ip| !ip.is_link_local() && !ip.is_unspecified()).map(|ip| ip.to_string())
}

/// Address of a known phone. Both the address and the hardware serial inside the service name must match: DHCP can hand a
/// phone's old address to somebody else's phone.
fn belongs_to_known(name: &str, ip: &str, known: &HashMap<String, String>) -> bool {
    known.get(ip).is_some_and(|serial| name.starts_with(&format!("adb-{serial}-")))
}

// --- the work --------------------------------------------------------------------------------

struct Service {
    name: String,
    ip: String,
    port: u16,
}

impl Service {
    fn address(&self) -> String {
        format!("{}:{}", self.ip, self.port)
    }
}

impl Wireless {
    pub fn new(adb: Arc<Adb>, emit: Box<dyn Fn(WirelessEvent) + Send + Sync>) -> Arc<Self> {
        Arc::new(Wireless {
            adb,
            dns_sd: "/usr/bin/dns-sd".into(),
            emit,
            patience: Patience { scan: Duration::from_secs(180), connect: Duration::from_secs(30), pause: Duration::from_millis(1500) },
            known: Mutex::default(),
            session: Mutex::default(),
            restoring: Mutex::default(),
        })
    }

    pub async fn pair(&self, address: &str, code: &str) -> Outcome {
        let said = match (host_port(address), pairing_code(code)) {
            (Ok(a), Ok(c)) => self.adb.host(&["pair", a, c], Duration::from_secs(30)).await,
            (Err(e), _) | (_, Err(e)) => Err(e),
        };
        outcome(said, is_pair_success, "Pairing failed")
    }

    pub async fn connect(self: &Arc<Self>, address: &str) -> Outcome {
        let address = match host_port(address) {
            Ok(a) => a,
            Err(message) => return Outcome { ok: false, message },
        };
        let result = outcome(self.adb.host(&["connect", address], Duration::from_secs(20)).await, is_connect_success, "Connection failed");
        if result.ok {
            // Another phone may have had this address before, and asking to connect undoes an earlier disconnect
            self.adb.forget(address);
            self.adb.ejected.lock().unwrap().remove(address);
            let (me, address) = (self.clone(), address.to_string());
            tauri::async_runtime::spawn(async move { me.remember(&address).await });
        }
        result
    }

    /// Reads the phone's hardware serial over the connection just made, so it can be recognised later. A phone that does
    /// not tell is never reconnected on its own.
    async fn remember(&self, address: &str) {
        let Some((ip, _)) = address.rsplit_once(':').filter(|(ip, _)| ip.parse::<std::net::Ipv4Addr>().is_ok()) else { return };
        let Ok(serial) = self.adb.hardware_serial(address).await else { return };
        if (4..=40).contains(&serial.len()) && serial.bytes().all(|b| b.is_ascii_alphanumeric()) {
            self.known.lock().unwrap().insert(ip.into(), serial);
        }
    }

    pub fn disconnect(&self, serial: &str) {
        if transport_rank(serial) == 0 {
            return;
        }
        let (adb, serial) = (self.adb.clone(), serial.to_string());
        tauri::async_runtime::spawn(async move { adb.host(&["disconnect", &serial], Duration::from_secs(10)).await });
    }

    /// Text for the QR code. The phone that scans it announces a pairing service under the name in the code.
    pub fn start_qr(self: &Arc<Self>) -> Result<String, String> {
        let mut raw = [0u8; 10];
        std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut raw)).map_err(|e| e.to_string())?;
        let hex = |bytes: &[u8]| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let (name, password) = (format!("droidwire-{}", hex(&raw[..4])), hex(&raw[4..]));
        let text = format!("WIFI:T:ADB;S:{name};P:{password};;");
        let me = self.clone();
        self.stop_qr();
        *self.session.lock().unwrap() = Some(tauri::async_runtime::spawn(async move {
            me.say("waiting", None);
            match me.pair_by_qr(&name, &password).await {
                Ok(()) => me.say("connected", None),
                Err(e) => me.say("error", Some(e)),
            }
        }));
        Ok(text)
    }

    /// Dropping the task also ends its dns-sd or adb process.
    pub fn stop_qr(&self) {
        if let Some(session) = self.session.lock().unwrap().take() {
            session.abort();
        }
    }

    fn say(&self, kind: &'static str, message: Option<String>) {
        (self.emit)(WirelessEvent { kind, message });
    }

    async fn pair_by_qr(self: &Arc<Self>, name: &str, password: &str) -> Result<(), String> {
        let deadline = Instant::now() + self.patience.scan;
        let phone = loop {
            if Instant::now() >= deadline {
                return Err("Timed out waiting for the phone to scan the code.".into());
            }
            match self.discover(PAIRING, |n| n == name).await.pop() {
                Some(phone) => break phone,
                None => tokio::time::sleep(self.patience.pause).await,
            }
        };
        self.say("pairing", None);
        let said = self.adb.host(&["pair", &phone.address(), password], Duration::from_secs(30)).await?;
        if !is_pair_success(&said) {
            return Err(if said.is_empty() { "Pairing failed".into() } else { said });
        }

        // Paired. The phone announces a separate service for connecting, on another port.
        self.say("connecting", None);
        let guid = paired_guid(&said);
        let deadline = Instant::now() + self.patience.connect;
        let mut problem = None;
        while Instant::now() < deadline {
            for found in self.discover(CONNECT, |n| guid.is_none_or(|g| n.starts_with(g))).await {
                if found.ip != phone.ip {
                    continue;
                }
                let result = self.connect(&found.address()).await;
                if result.ok {
                    return Ok(());
                }
                problem = Some(result.message); // the port may be from before Wireless debugging restarted
            }
            tokio::time::sleep(self.patience.pause).await;
        }
        Err(problem.unwrap_or_else(|| {
            "Paired, but the connect port never appeared - connect manually with the IP and port from the Wireless debugging screen.".into()
        }))
    }

    /// Called on every device poll. Returns at once; a phone that comes back is seen by a later poll.
    pub fn restore(self: &Arc<Self>, found: &[DeviceRow]) {
        let missing = self.missing(found);
        if missing.is_empty() {
            return;
        }
        {
            let mut r = self.restoring.lock().unwrap();
            if r.busy || r.last.is_some_and(|t| t.elapsed() < RESTORE_EVERY) {
                return;
            }
            *r = Restoring { busy: true, last: Some(Instant::now()) };
        }
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            me.find_again(&missing).await;
            me.restoring.lock().unwrap().busy = false;
        });
    }

    /// Known phones that no connection reaches now, except the ones the user disconnected.
    fn missing(&self, found: &[DeviceRow]) -> HashMap<String, String> {
        let mut missing = self.known.lock().unwrap().clone();
        let ejected = self.adb.ejected.lock().unwrap();
        missing.retain(|ip, serial| {
            let gone_on_purpose = ejected.iter().any(|e| e.rsplit_once(':').is_some_and(|(host, _)| host == ip));
            let reachable = found.iter().any(|d| self.adb.known_hardware(&d.serial).as_ref() == Some(serial));
            !gone_on_purpose && !reachable
        });
        missing
    }

    async fn find_again(self: &Arc<Self>, missing: &HashMap<String, String>) {
        let ours = |name: &str| missing.values().any(|serial| name.starts_with(&format!("adb-{serial}-")));
        for phone in self.discover(CONNECT, ours).await {
            if !belongs_to_known(&phone.name, &phone.ip, missing) {
                continue;
            }
            let address = phone.address();
            // adb answers "already connected" for a dead connection it still lists, and leaves it dead
            let rows = self.adb.exec(None, &["devices"]).await.unwrap_or_default();
            if crate::parse::parse_devices(&rows).iter().any(|r| r.serial == address && r.state == "offline") {
                let _ = self.adb.host(&["disconnect", &address], Duration::from_secs(10)).await;
            }
            // The user may have disconnected it while we were looking
            if self.missing(&[]).contains_key(&phone.ip) {
                self.connect(&address).await;
            }
        }
    }

    /// Announced services whose name is wanted. Ends as soon as the first wanted name has shown up.
    async fn discover(&self, service: &str, wanted: impl Fn(&str) -> bool) -> Vec<Service> {
        let kind = format!("{service}._tcp");
        let names = |out: &str| parse_browse(out, service).into_iter().filter(|n| wanted(n)).take(MAX_INSTANCES).collect::<Vec<_>>();
        let seen = self.dns_sd(&["-B", &kind, "local"], BROWSE, |out| !names(out).is_empty()).await;
        let mut found = Vec::new();
        for name in names(&seen) {
            let Some((host, port)) = parse_lookup(&self.dns_sd(&["-L", &name, &kind, "local"], LOOKUP, |o| parse_lookup(o).is_some()).await) else {
                continue;
            };
            if let Some(ip) = parse_address(&self.dns_sd(&["-G", "v4", &host], LOOKUP, |o| parse_address(o).is_some()).await) {
                found.push(Service { name, ip, port });
            }
        }
        found
    }

    async fn dns_sd(&self, args: &[&str], limit: Duration, enough: impl Fn(&str) -> bool) -> String {
        let mut cmd = tokio::process::Command::new(&self.dns_sd);
        cmd.args(args);
        self.adb.read_until(cmd, limit, enough).await
    }
}

fn outcome(said: Result<String, String>, success: fn(&str) -> bool, otherwise: &str) -> Outcome {
    match said {
        Ok(text) => Outcome { ok: success(&text), message: if text.is_empty() { otherwise.into() } else { text } },
        Err(message) => Outcome { ok: false, message },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use tauri::async_runtime::block_on;

    #[test]
    fn addresses_and_codes_are_checked_before_adb_sees_them() {
        assert_eq!(host_port(" 192.168.1.20:37099 "), Ok("192.168.1.20:37099"));
        assert_eq!(host_port("phone.local:5555"), Ok("phone.local:5555"));
        for bad in ["", "nohost", "1.2.3.4", "1.2.3.4:0", "1.2.3.4:99999", "1.2.3.4:+5", "-s x:1", "-x:1", "1.2.3.4:5555 extra", ":5555"] {
            assert!(host_port(bad).is_err(), "{bad}");
        }
        assert_eq!(pairing_code(" 123456 "), Ok("123456"));
        assert!(pairing_code("12345").is_err() && pairing_code("abcdef").is_err());
    }

    #[test]
    fn adb_answers_are_read() {
        assert!(is_pair_success("Successfully paired to 1.2.3.4:5 [guid=adb-AB12-x]"));
        assert_eq!(paired_guid("Successfully paired to 1.2.3.4:5 [guid=adb-AB12-x]"), Some("adb-AB12-x"));
        assert_eq!(paired_guid("Successfully paired"), None);
        assert!(is_connect_success("already connected to 1.2.3.4:5555"));
        assert!(!is_connect_success("failed to connect to 1.2.3.4:5555"));
    }

    // Copied from macOS's dns-sd
    #[test]
    fn dns_sd_output_is_read() {
        let browse = "Browsing for _adb-tls-pairing._tcp.local\nTimestamp     A/R    Flags  if Domain               Service Type         Instance Name\n\
            17:22:57.771  Add        3   1 local.               _adb-tls-pairing._tcp.   droidwire-ab\n\
            17:22:57.771  Add        2  11 local.               _adb-tls-pairing._tcp.   droidwire-ab\n\
            17:22:58.000  Rmv        0  11 local.               _adb-tls-pairing._tcp.   gone\n";
        assert_eq!(parse_browse(browse, PAIRING), ["droidwire-ab"]);
        let lookup = "17:22:59.796  x._adb-tls-connect._tcp.local. can be reached at Android.local.:41234 (interface 11)";
        assert_eq!(parse_lookup(lookup), Some(("Android.local.".into(), 41234)));
        assert_eq!(parse_lookup("garbage"), None);
        let address = "17:23:01.8  Add  40000003  1  Android.local.  169.254.1.2  240\n17:23:01.8  Add  40000002  11  Android.local.  192.168.68.112  240";
        assert_eq!(parse_address(address), Some("192.168.68.112".into()));
    }

    #[test]
    fn a_phone_is_known_only_by_address_and_serial_together() {
        let known = HashMap::from([("10.0.0.5".to_string(), "AAA111".to_string())]);
        assert!(belongs_to_known("adb-AAA111-x1", "10.0.0.5", &known));
        assert!(!belongs_to_known("adb-AAA1112-x1", "10.0.0.5", &known));
        assert!(!belongs_to_known("adb-OTHER9-x1", "10.0.0.5", &known));
        assert!(!belongs_to_known("adb-AAA111-x1", "10.0.0.6", &known));
    }

    /// A stand-in phone. `pairing` and `connect` hold "<name> <ip> <port>" lines it announces, `log` what adb was asked.
    struct Rig {
        dir: PathBuf,
        wireless: Arc<Wireless>,
        events: Arc<Mutex<Vec<WirelessEvent>>>,
    }

    fn rig(name: &str) -> Rig {
        let dir = std::env::temp_dir().join(format!("dw-rust-wifi-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let program = |name: &str, text: &str| {
            let path = dir.join(name);
            std::fs::write(&path, text).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        };
        let adb = program(
            "adb",
            r#"#!/bin/sh
cd "${0%/*}"
[ "$1" = -s ] || echo "$*" >> log
case "$1" in
pair) [ -e refuse ] && { echo "Failed: Wrong password or connection was dropped."; exit 1; }
  echo "Successfully paired to $2 [guid=adb-AAA111-x1]";;
connect) grep -q " ${2%:*} ${2#*:}\$" connect || { echo "failed to connect to $2"; exit 0; }
  echo "connected to $2";;
devices) printf 'List of devices attached\n'; cat rows 2>/dev/null;;
-s) echo AAA111;;
esac
"#,
        );
        let dns_sd = program(
            "dns-sd",
            r#"#!/bin/sh
cd "${0%/*}"
echo "$1" >> lookups
case "$*" in *pairing*) f=pairing;; *) f=connect;; esac
case "$1" in
-B) while read -r n ip port; do echo "1:00 Add 2 11 local. $2. $n"; done < $f;;
-L) while read -r n ip port; do [ "$n" = "$2" ] && echo "1:00 $n can be reached at $ip.local.:$port (interface 11)"; done < $f;;
-G) echo "1:00 Add 2 11 $3 ${3%.local.} 120";;
esac
exec sleep 30
"#,
        );
        for f in ["pairing", "connect", "log", "lookups"] {
            std::fs::write(dir.join(f), "").unwrap();
        }
        let events: Arc<Mutex<Vec<WirelessEvent>>> = Arc::default();
        let seen = events.clone();
        let mut wireless = Wireless::new(Arc::new(Adb::new(adb)), Box::new(move |e| seen.lock().unwrap().push(e)));
        let w = Arc::get_mut(&mut wireless).unwrap();
        w.dns_sd = dns_sd;
        w.patience = Patience { scan: Duration::from_secs(8), connect: Duration::from_secs(4), pause: Duration::from_millis(50) };
        Rig { dir, wireless, events }
    }

    impl Rig {
        fn set(&self, file: &str, text: &str) {
            let fresh = self.dir.join("fresh");
            std::fs::write(&fresh, text).unwrap();
            std::fs::rename(fresh, self.dir.join(file)).unwrap();
        }

        fn read(&self, file: &str) -> String {
            std::fs::read_to_string(self.dir.join(file)).unwrap()
        }

        fn kinds(&self) -> Vec<&'static str> {
            self.events.lock().unwrap().iter().map(|e| e.kind).collect()
        }

        fn until(&self, what: &str, done: impl Fn() -> bool) {
            let end = Instant::now() + Duration::from_secs(12);
            while !done() {
                assert!(Instant::now() < end, "timed out waiting for {what}; events {:?}; adb log:\n{}", self.events.lock().unwrap(), self.read("log"));
                std::thread::sleep(Duration::from_millis(20));
            }
        }

        fn known(&self) -> Option<String> {
            self.wireless.known.lock().unwrap().get("10.0.0.5").cloned()
        }

        /// Connected once on purpose, then gone.
        fn known_phone(&self) {
            self.set("connect", "adb-AAA111-x1 10.0.0.5 4001\n");
            assert!(block_on(self.wireless.connect("10.0.0.5:4001")).ok);
            self.until("the serial", || self.known().is_some());
            self.set("log", "");
        }

        fn idle(&self) -> bool {
            !self.wireless.restoring.lock().unwrap().busy
        }
    }

    impl Drop for Rig {
        fn drop(&mut self) {
            self.wireless.stop_qr();
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn scanning_the_code_pairs_and_connects_that_phone_only() {
        let r = rig("qr");
        let text = r.wireless.start_qr().unwrap();
        let name = text.strip_prefix("WIFI:T:ADB;S:").unwrap().split(';').next().unwrap().to_string();
        let password = text.split(";P:").nth(1).unwrap().strip_suffix(";;").unwrap().to_string();
        r.set("pairing", &format!("studio-other 10.0.0.9 1111\n{name} 10.0.0.5 3001\n"));
        // Another phone is announced first, on an address that starts the same
        r.set("connect", "adb-BBB222-x1 10.0.0.55 4002\nadb-AAA111-x1 10.0.0.5 4001\n");
        r.until("connected", || r.kinds().contains(&"connected"));
        assert_eq!(r.kinds(), ["waiting", "pairing", "connecting", "connected"]);
        assert_eq!(r.read("log"), format!("pair 10.0.0.5:3001 {password}\nconnect 10.0.0.5:4001\n"));
        r.until("the serial", || r.known().is_some());
        assert_eq!(r.known().unwrap(), "AAA111");
        assert!(r.wireless.adb.children_empty(), "a dns-sd was left running");
    }

    #[test]
    fn closing_the_dialog_ends_the_search_silently() {
        let r = rig("qr-stop");
        r.wireless.start_qr().unwrap();
        r.until("a search", || !r.wireless.adb.children_empty());
        r.wireless.stop_qr();
        r.until("the search to end", || r.wireless.adb.children_empty());
        assert_eq!(r.kinds(), ["waiting"]);
    }

    #[test]
    fn pairing_problems_are_reported() {
        let r = rig("qr-refused");
        r.set("refuse", "");
        let text = r.wireless.start_qr().unwrap();
        r.set("pairing", &format!("{} 10.0.0.5 3001\n", &text["WIFI:T:ADB;S:".len()..text.find(";P:").unwrap()]));
        r.until("an error", || r.kinds().contains(&"error"));
        assert!(r.events.lock().unwrap().last().unwrap().message.as_ref().unwrap().contains("Wrong password"));
        assert!(!block_on(r.wireless.pair("10.0.0.5:3001", "123456")).ok);
        assert!(!block_on(r.wireless.connect("10.0.0.5:9")).ok, "adb exits 0 after a failed connect");
        assert_eq!(block_on(r.wireless.pair("10.0.0.5:3001", "12")).message, "The pairing code is 6 digits");
    }

    #[test]
    fn a_known_phone_is_found_again_on_its_new_port() {
        let r = rig("restore");
        r.wireless.restore(&[]);
        assert!(r.idle() && r.read("lookups").is_empty(), "nothing is known yet");
        r.known_phone();
        r.set("connect", "adb-AAA111-x1 10.0.0.5 4777\n");
        r.set("rows", "10.0.0.5:4777\toffline\n");
        r.wireless.restore(&[]);
        r.until("the search", || r.idle());
        assert_eq!(r.read("log"), "devices\ndisconnect 10.0.0.5:4777\nconnect 10.0.0.5:4777\n");
        let looked = r.read("lookups");
        r.wireless.restore(&[]);
        assert!(r.idle() && r.read("lookups") == looked, "searches are spaced out");
    }

    #[test]
    fn another_phone_on_the_old_address_is_left_alone() {
        let r = rig("restore-other");
        r.known_phone();
        r.set("connect", "adb-BBB222-x1 10.0.0.5 4001\n");
        r.wireless.restore(&[]);
        r.until("the search", || r.idle());
        assert_eq!(r.read("log"), "");
    }

    #[test]
    fn a_reachable_or_disconnected_phone_is_not_searched_for() {
        let r = rig("restore-skip");
        r.known_phone();
        // The same phone over USB: reachable, whatever the connection
        r.set("rows", "USB1\tdevice\n");
        let (found, _) = block_on(r.wireless.adb.devices()).unwrap();
        assert!(r.wireless.missing(&found).is_empty());
        assert_eq!(r.wireless.missing(&[]).len(), 1);
        r.wireless.adb.ejected.lock().unwrap().insert("10.0.0.5:4001".into());
        assert!(r.wireless.missing(&[]).is_empty());
        // Connecting again on purpose brings it back
        assert!(block_on(r.wireless.connect("10.0.0.5:4001")).ok);
        assert_eq!(r.wireless.missing(&[]).len(), 1);
    }

    /// Uses the Mac's real Bonjour, so it announces a made-up service with a loopback address on the network:
    /// cargo test real_bonjour -- --ignored
    #[test]
    #[ignore]
    fn real_bonjour_finds_an_announced_service() {
        let mut announce = std::process::Command::new("/usr/bin/dns-sd")
            .args(["-P", "adb-TEST0001-x1", "_droidwire-t._tcp", "local", "41234", "droidwire-test.local", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_secs(1));
        let w = Wireless::new(Arc::new(Adb::new("adb".into())), Box::new(|_| {}));
        let started = Instant::now();
        let found = block_on(w.discover("_droidwire-t", |n| n.starts_with("adb-TEST0001-")));
        let took = started.elapsed();
        let _ = announce.kill();
        let _ = announce.wait();
        assert_eq!(found.iter().map(Service::address).collect::<Vec<_>>(), ["127.0.0.1:41234"]);
        assert!(took < Duration::from_secs(3), "{took:?}");
    }
}
