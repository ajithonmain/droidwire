//! A tiny program (`phone-helper/`) for the two things Android gives only to code running on the phone: app icons and the
//! clipboard. It is copied over, run as the adb shell user and deleted at once. Nothing is installed.

use crate::adb::Adb;
use crate::preview::Scratch;
use std::time::Duration;

const PROGRAM: &[u8] = include_bytes!("../../phone-helper/helper.jar");

/// Copies the program over and returns the command that runs `class` of it. The program deletes its own file first; the
/// `rm` is for a phone that could not start it.
pub async fn ready(adb: &Adb, serial: &str, class: &str, args: &str) -> Result<String, String> {
    let scratch = Scratch::new("helper")?;
    let local = scratch.0.join("helper.jar");
    std::fs::write(&local, PROGRAM).map_err(|e| e.to_string())?;
    // The folder's name is unique, so two uses at once never share a file
    let odd = "Could not prepare the phone helper";
    let id = scratch.0.file_name().and_then(|n| n.to_str()).ok_or(odd)?;
    let remote = format!("/data/local/tmp/{id}.jar");
    adb.exec_for(Duration::from_secs(20), Some(serial), &["push", local.to_str().ok_or(odd)?, &remote]).await?;
    Ok(format!("CLASSPATH={remote} app_process / {class} {args} 2>/dev/null; rm -f {remote}"))
}
