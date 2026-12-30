// Read-only window metadata for one pid, for the HW18 capture: prints one line per window of that pid (all layers, on- and off-screen):
// "id layer x y w h onscreen alpha sharing store". Window titles, owner names and pixels are never read or printed.
import CoreGraphics
import Foundation
guard CommandLine.arguments.count == 2, let pid = Int(CommandLine.arguments[1]),
      let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { exit(2) }
for w in list where (w[kCGWindowOwnerPID as String] as? Int) == pid {
  let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
  let n = { (k: String) -> Int in (b[k] as? NSNumber)?.intValue ?? -1 }
  let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? -1
  print("id=\(w[kCGWindowNumber as String] ?? "?") layer=\(w[kCGWindowLayer as String] ?? "?") x=\(n("X")) y=\(n("Y")) w=\(n("Width")) h=\(n("Height")) onscreen=\(w[kCGWindowIsOnscreen as String] ?? false) alpha=\(String(format: "%.2f", alpha)) sharing=\(w[kCGWindowSharingState as String] ?? "?") store=\(w[kCGWindowStoreType as String] ?? "?")")
}
