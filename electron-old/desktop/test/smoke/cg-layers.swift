// Smoke helper: prints "layer x y w h onscreen" for every window owned by the given pid (window metadata only).
import CoreGraphics
import Foundation
guard CommandLine.arguments.count == 2, let pid = Int(CommandLine.arguments[1]),
      let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { exit(2) }
for w in list where (w[kCGWindowOwnerPID as String] as? Int) == pid {
  let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
  let n = { (k: String) -> Int in (b[k] as? NSNumber)?.intValue ?? -1 }
  print("layer=\(w[kCGWindowLayer as String] ?? "?") x=\(n("X")) y=\(n("Y")) w=\(n("Width")) h=\(n("Height")) onscreen=\(w[kCGWindowIsOnscreen as String] ?? false)")
}
