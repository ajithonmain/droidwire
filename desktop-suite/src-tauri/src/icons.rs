//! The real names and icons of the apps on the phone, as Android itself draws them (`phone-helper/AppIcons.java`).

use crate::adb::Adb;
use crate::helper;
use crate::parse::sh_quote;
use crate::tools::is_package;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use std::time::Duration;

const LIMIT: Duration = Duration::from_secs(40);
/// Keeps the command line short and the answer small. The screens ask again for the rest.
const MOST: usize = 80;

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppFace {
    pub pkg: String,
    pub name: String,
    pub icon: String,
}

pub async fn faces(adb: &Adb, serial: &str, packages: &[String]) -> Result<Vec<AppFace>, String> {
    // Android's own package is the one name without a dot
    let packages: Vec<String> = packages.iter().filter(|p| *p == "android" || is_package(p)).take(MOST).cloned().collect();
    if packages.is_empty() {
        return Ok(vec![]);
    }
    let names = packages.iter().map(|p| sh_quote(p)).collect::<Result<Vec<_>, _>>()?.join(" ");
    let command = helper::ready(adb, serial, "AppIcons", &names).await?;
    Ok(parse(&adb.exec_for(LIMIT, Some(serial), &["shell", &command]).await?, &packages))
}

/// Only complete lines about packages that were asked for, with a real PNG. Phones may print other things in between.
fn parse(said: &str, asked: &[String]) -> Vec<AppFace> {
    said.lines()
        .filter_map(|line| {
            let mut parts = line.trim_end().strip_prefix("DW|")?.split('|');
            let (pkg, name, icon) = (parts.next()?, parts.next()?, parts.next()?);
            let name = String::from_utf8(STANDARD.decode(name).ok()?).ok()?;
            let name: String = name.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
            let png = STANDARD.decode(icon).ok()?.starts_with(b"\x89PNG\r\n\x1a\n");
            (png && !name.is_empty() && asked.iter().any(|a| a == pkg))
                .then(|| AppFace { pkg: pkg.into(), name, icon: format!("data:image/png;base64,{icon}") })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_whole_answers_about_the_asked_apps_count() {
        let png = STANDARD.encode(b"\x89PNG\r\n\x1a\nrest");
        let name = STANDARD.encode("Car\n  Parking");
        let asked = ["com.a".to_string(), "com.b".to_string()];
        let said = format!("WARNING: linker\r\nDW|com.a|{name}|{png}\r\nDW|com.other|{name}|{png}\nDW|com.b|{name}|{}\nDW|com.b|{name}\nDW|com.b|%%|{png}\nDW|com.b||{png}\n", STANDARD.encode("<svg>"));
        assert_eq!(parse(&said, &asked), [AppFace { pkg: "com.a".into(), name: "Car Parking".into(), icon: format!("data:image/png;base64,{png}") }]);
    }
}
