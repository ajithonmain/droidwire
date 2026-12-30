//! Device Tools: phone details, installed apps, remote keys, opening apps, installing APKs.

use crate::adb::Adb;
use crate::parse::sh_quote;
use serde::Serialize;
use std::path::Path;
use std::time::Duration;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Battery {
    level: i64,
    status: &'static str,
    health: &'static str,
    temperature_c: Option<f64>,
    voltage_mv: Option<u64>,
    technology: Option<String>,
    power_source: &'static str,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Details {
    model: String,
    manufacturer: String,
    android_version: String,
    sdk: String,
    build_id: String,
    security_patch: String,
    serial: String,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Mount {
    mount: String,
    total: u64,
    used: u64,
    free: u64,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledApp {
    pkg: String,
    apk_path: String,
}

pub async fn battery(adb: &Adb, serial: &str) -> Result<Battery, String> {
    Ok(parse_battery(&adb.shell(serial, "dumpsys battery").await?))
}

pub async fn details(adb: &Adb, serial: &str) -> Result<Details, String> {
    Ok(parse_details(&adb.shell(serial, "getprop").await?, serial))
}

pub async fn mounts(adb: &Adb, serial: &str) -> Result<Vec<Mount>, String> {
    // df fails as a whole when one of the three may not be read, but still prints the others
    Ok(parse_mounts(&adb.shell(serial, "df -k /sdcard /data /system 2>/dev/null; true").await?))
}

pub async fn apps(adb: &Adb, serial: &str, include_system: bool) -> Result<Vec<InstalledApp>, String> {
    let command = if include_system { "pm list packages -f" } else { "pm list packages -f -3" };
    Ok(parse_apps(&adb.exec_for(Duration::from_secs(30), Some(serial), &["shell", command]).await?))
}

fn parse_battery(out: &str) -> Battery {
    // By whole line: "Max charging voltage: 5000000" must not pass for "voltage"
    let field = |name: &str| out.lines().find_map(|l| l.trim().strip_prefix(name)?.strip_prefix(':')).map(str::trim).filter(|v| !v.is_empty());
    let powered = |by: &str| field(&format!("{by} powered")) == Some("true");
    let voltage = field("voltage").and_then(|v| v.parse::<u64>().ok());
    Battery {
        level: field("level").and_then(|v| v.parse().ok()).unwrap_or(-1),
        status: match field("status") {
            Some("2") => "Charging",
            Some("3") => "Discharging",
            Some("4") => "Not charging",
            Some("5") => "Full",
            _ => "Unknown",
        },
        health: match field("health") {
            Some("2") => "Good",
            Some("3") => "Overheat",
            Some("4") => "Dead",
            Some("5") => "Over voltage",
            Some("6") => "Failure",
            Some("7") => "Cold",
            _ => "Unknown",
        },
        temperature_c: field("temperature").and_then(|v| v.parse::<i64>().ok()).map(|t| t as f64 / 10.0),
        // Some phones, such as Pixels, report microvolts
        voltage_mv: voltage.map(|v| if v > 100_000 { (v + 500) / 1000 } else { v }),
        technology: field("technology").map(String::from),
        power_source: if powered("AC") {
            "AC"
        } else if powered("Wireless") {
            "Wireless"
        } else if powered("USB") {
            "USB"
        } else {
            "Battery"
        },
    }
}

fn parse_details(out: &str, serial: &str) -> Details {
    let prop = |key: &str| {
        let start = format!("[{key}]: [");
        out.lines().find_map(|l| l.trim().strip_prefix(&start)?.strip_suffix(']')).unwrap_or_default().to_string()
    };
    Details {
        model: prop("ro.product.model"),
        manufacturer: prop("ro.product.manufacturer"),
        android_version: prop("ro.build.version.release"),
        sdk: prop("ro.build.version.sdk"),
        build_id: prop("ro.build.id"),
        security_patch: prop("ro.build.version.security_patch"),
        serial: serial.into(),
    }
}

fn parse_mounts(out: &str) -> Vec<Mount> {
    let mut mounts: Vec<Mount> = Vec::new();
    for line in out.lines() {
        let f: Vec<&str> = line.split_whitespace().collect();
        let kb = |i: usize| f.get(i)?.parse::<u64>().ok().map(|v| v * 1024);
        let (true, Some(total), Some(used), Some(free)) = (f.len() >= 6, kb(1), kb(2), kb(3)) else { continue };
        let mount = f[f.len() - 1].to_string();
        if total > 0 && !mounts.iter().any(|m| m.mount == mount) {
            mounts.push(Mount { mount, total, used, free });
        }
    }
    mounts
}

fn parse_apps(out: &str) -> Vec<InstalledApp> {
    // The path can contain "=" itself: package:/data/app/~~Ab==/com.example-Cd==/base.apk=com.example
    let split = |l: &str| l.trim().strip_prefix("package:")?.rsplit_once('=').map(|(a, p)| (a.to_string(), p.to_string()));
    let mut apps: Vec<_> = out.lines().filter_map(split).filter(|(a, p)| !a.is_empty() && !p.is_empty()).map(|(apk_path, pkg)| InstalledApp { pkg, apk_path }).collect();
    apps.sort_by_cached_key(|a| a.pkg.to_lowercase());
    apps
}

// --- remote keys and opening apps ---------------------------------------------------
// Success below means only that Android accepted the command, not that music plays or the app is in front. Errors never
// repeat what the phone printed.

fn key_code(action: &str) -> Option<u32> {
    Some(match action {
        "playPause" => 85,
        "next" => 87,
        "previous" => 88,
        "volumeUp" => 24,
        "volumeDown" => 25,
        "mute" => 164,
        "home" => 3,
        "back" => 4,
        "overview" => 187,
        "wake" => 224,
        "sleep" => 223,
        _ => return None,
    })
}

/// What Android prints when it refuses, often with exit status 0. Kept specific: a bare "exception" or "failed" could be
/// part of an app's class name.
fn refused(output: &str) -> bool {
    let out = output.to_lowercase();
    let phrases = ["exception occurred", "security exception", "permission denial", "can't find service", "cant find service", "inject_events", "usage:"];
    phrases.iter().any(|p| out.contains(p))
        || out.split_whitespace().any(|w| w.find("java.").is_some_and(|i| w[i..].contains("exception")))
        || out.trim_end().rsplit_once(':').is_some_and(|(_, end)| end.trim() == "not found")
        || out.lines().any(|l| l.trim_start().strip_prefix("error").is_some_and(|rest| !rest.starts_with(|c: char| c.is_alphanumeric() || c == '_')))
}

pub fn start_failed(output: &str) -> bool {
    const ALREADY_OPEN: [&str; 2] = [
        "warning: activity not started, its current task has been brought to the front",
        "warning: activity not started, intent has been delivered to currently running top-most instance.",
    ];
    refused(output)
        || output.to_lowercase().lines().any(|l| {
            let status = l.trim_start().strip_prefix("status:").map(str::trim);
            status.is_some_and(|s| !s.is_empty() && s.split(|c: char| !c.is_alphanumeric()).next() != Some("ok"))
                || (l.contains("activity not started") && !ALREADY_OPEN.iter().any(|ok| l.contains(ok)))
        })
}

pub fn is_package(name: &str) -> bool {
    let part = |p: &str| p.starts_with(|c: char| c.is_ascii_alphabetic()) && p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    name.len() <= 255 && name.contains('.') && name.split('.').all(part)
}

/// No fallback: guessing user 0 could open the app in the wrong profile.
fn current_user(output: &str) -> Option<u32> {
    let text = output.trim();
    ((1..=5).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit())).then(|| text.parse().ok())?
}

/// The first line that is exactly `<pkg>/<class>`. Everything else the phone prints is ignored, never run.
fn launcher_component<'a>(output: &'a str, pkg: &str) -> Option<&'a str> {
    output.lines().map(str::trim).find(|line| {
        line.strip_prefix(pkg).and_then(|rest| rest.strip_prefix('/')).is_some_and(|class| {
            let class = class.strip_prefix('.').unwrap_or(class);
            class.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_' || c == '$')
                && class.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.$".contains(&b))
        })
    })
}

pub async fn press(adb: &Adb, serial: &str, action: &str) -> Result<(), String> {
    let code = key_code(action).ok_or("Unsupported phone control")?;
    match refused(&adb.shell(serial, &format!("input keyevent {code}")).await?) {
        true => Err("The phone did not accept that control. Unlock it and try again.".into()),
        false => Ok(()),
    }
}

pub async fn launch(adb: &Adb, serial: &str, pkg: &str) -> Result<(), String> {
    start(adb, serial, pkg, "").await
}

/// In a window of its own (Android's windowing mode 5) on another display of the phone.
pub async fn launch_on(adb: &Adb, serial: &str, pkg: &str, display: u32) -> Result<(), String> {
    start(adb, serial, pkg, &format!("--display {display} --windowingMode 5 ")).await
}

/// What starts the app, and for which Android user.
pub async fn component(adb: &Adb, serial: &str, pkg: &str) -> Result<(String, String), String> {
    if !is_package(pkg) {
        return Err("Invalid Android package name".into());
    }
    let user = current_user(&adb.shell(serial, "am get-current-user").await?).ok_or("Could not determine the active Android user on this phone.")?;
    let intent = format!("--user {user} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER");
    let found = adb.shell(serial, &format!("cmd package resolve-activity --brief {intent} {}", sh_quote(pkg)?)).await?;
    let component = launcher_component(&found, pkg).ok_or("This package has no accessible launcher activity on this phone")?;
    Ok((component.into(), intent))
}

async fn start(adb: &Adb, serial: &str, pkg: &str, place: &str) -> Result<(), String> {
    let (component, intent) = component(adb, serial, pkg).await?;
    match start_failed(&adb.shell(serial, &format!("am start -W {place}{intent} -n {}", sh_quote(&component)?)).await?) {
        true => Err("Android could not open this app. Unlock the phone and try again.".into()),
        false => Ok(()),
    }
}

/// Installs, or updates an app that is already there and keeps its data.
pub async fn install(adb: &Adb, serial: &str, apk: &Path) -> Result<(), String> {
    let is_apk = apk.extension().is_some_and(|e| e.eq_ignore_ascii_case("apk"));
    if !apk.is_absolute() || !is_apk || !apk.is_file() {
        return Err("Not an APK file".into());
    }
    let path = apk.to_str().ok_or("Not an APK file")?;
    let said = adb.host(&["-s", serial, "install", "-r", path], Duration::from_secs(300)).await.map_err(|e| install_error(&e))?;
    // Old versions of Android report a refusal with exit status 0
    if said.contains("Failure [") { Err(install_error(&said)) } else { Ok(()) }
}

/// The phone's reason without adb's wording around it, which repeats the path on this Mac.
fn install_error(said: &str) -> String {
    let reason = said.split_once("Failure [").map(|(_, r)| r.rsplit_once(']').map_or(r, |(r, _)| r));
    reason.unwrap_or(said).trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn battery_reads_whole_lines() {
        let out = "Current Battery Service state:\n  AC powered: false\n  USB powered: true\n  Max charging voltage: 5000000\n  status: 2\n  health: 2\n  level: 87\n  voltage: 4454\n  temperature: 357\n  technology: Li-poly\n  cid state: 0\n";
        let b = parse_battery(out);
        assert_eq!((b.level, b.status, b.health, b.voltage_mv, b.power_source), (87, "Charging", "Good", Some(4454), "USB"));
        assert_eq!((b.temperature_c, b.technology.as_deref()), (Some(35.7), Some("Li-poly")));
        assert_eq!(parse_battery("voltage: 4123456").voltage_mv, Some(4123));
        assert_eq!(parse_battery("temperature: -15").temperature_c, Some(-1.5));
        let empty = parse_battery("");
        assert_eq!((empty.level, empty.status, empty.voltage_mv, empty.power_source), (-1, "Unknown", None, "Battery"));
    }

    #[test]
    fn details_mounts_and_apps() {
        let d = parse_details("[ro.product.model]: [edge [20]]\r\n[ro.product.model.extra]: [no]\n[ro.build.id]: []\n", "S");
        assert_eq!((d.model.as_str(), d.build_id.as_str(), d.sdk.as_str(), d.serial.as_str()), ("edge [20]", "", "", "S"));

        let m = parse_mounts("Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/fuse 100 40 60 40% /storage/emulated\n/dev/a 100 40 60 40% /storage/emulated\nnone 0 0 0 0% /x\n/dev/b 10 9 1 90% /\n");
        assert_eq!(m.iter().map(|m| (m.mount.as_str(), m.total)).collect::<Vec<_>>(), [("/storage/emulated", 102_400), ("/", 10_240)]);

        let a = parse_apps("package:/data/app/~~Ab==/org.b-Cd==/base.apk=org.b\r\npackage:/system/a.apk=Com.a\nWARNING: x=y\npackage:=z\n");
        assert_eq!(a.iter().map(|a| (a.pkg.as_str(), a.apk_path.as_str())).collect::<Vec<_>>(), [("Com.a", "/system/a.apk"), ("org.b", "/data/app/~~Ab==/org.b-Cd==/base.apk")]);
    }

    #[test]
    fn refusals_are_seen_despite_exit_status_0() {
        for out in [
            "java.lang.SecurityException: Injecting input events requires INJECT_EVENTS",
            "Exception occurred while executing",
            "Error: Unknown option",
            "cmd: Can't find service: input",
            "Permission Denial: not allowed",
            "input: not found\n",
            "Usage: input [<source>]",
            "Status: ok\nError type 3",
        ] {
            assert!(refused(out), "{out}");
        }
        for out in ["", " \n", "Activity: com.example/.ErrorActivity", "errors_app started"] {
            assert!(!refused(out), "{out}");
        }
        for out in ["Status: timeout", "Status: error", "Status: okay", "Warning: Activity not started, unknown reason", "Error: Activity not started, unable to resolve Intent"] {
            assert!(start_failed(out), "{out}");
        }
        for out in [
            "Starting: Intent { cmp=com.example/.Main }\nStatus: ok\nLaunchState: COLD\nComplete",
            "Warning: Activity not started, its current task has been brought to the front\nStatus: ok",
            "Warning: Activity not started, intent has been delivered to currently running top-most instance.",
            "",
        ] {
            assert!(!start_failed(out), "{out}");
        }
    }

    #[test]
    fn only_the_requested_app_can_be_opened() {
        for ok in ["com.example.app", "a.b", "com.Example_1.app2"] {
            assert!(is_package(ok), "{ok}");
        }
        for bad in ["", "a", ".a.b", "a..b", "a.b.", "1a.b", "a.1b", "a._b", "com.x; reboot", "com.x'", "com.x\n", "com.exam-ple.app", &format!("a.{}", "b".repeat(254))] {
            assert!(!is_package(bad), "{bad}");
        }
        assert_eq!((current_user("  7 \n"), current_user("99999"), current_user("0")), (Some(7), Some(99999), Some(0)));
        for bad in ["", "abc", "-1", "+3", "1 2", "123456", "0\nextra", "1;reboot"] {
            assert_eq!(current_user(bad), None, "{bad}");
        }
        let pick = |out| launcher_component(out, "com.x.app");
        assert_eq!(pick("priority=0 isDefault=true\ncom.x.application/.Main\nandroid/com.R\ncom.x.app/.First\r\ncom.x.app/.Second"), Some("com.x.app/.First"));
        assert_eq!(pick("com.x.app/com.x.app.Outer$Inner"), Some("com.x.app/com.x.app.Outer$Inner"));
        for bad in ["", "No activity found", "COM.X.APP/.Main", "com.x.app/", "com.x.app//x", "com.x.app/a/b", "com.x.app/1Main", "com.x.app/.Main; reboot", "com.x.app/.Main$(reboot)", "com.x.app/.Main'"] {
            assert_eq!(pick(bad), None, "{bad}");
        }
        assert_eq!((key_code("home"), key_code("home; reboot"), key_code("")), (Some(3), None, None));
    }

    #[test]
    fn install_errors_leave_the_mac_path_out() {
        let said = "adb: failed to install /Users/me/x.apk: Failure [INSTALL_FAILED_VERSION_DOWNGRADE: Downgrade [1 < 2]]";
        assert_eq!(install_error(said), "INSTALL_FAILED_VERSION_DOWNGRADE: Downgrade [1 < 2]");
        assert_eq!(install_error("adb: device offline\n"), "adb: device offline");
    }
}
