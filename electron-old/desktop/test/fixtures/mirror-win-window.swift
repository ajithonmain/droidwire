// Test fixture for the dwwin real-binary test: opens one (or, with --two, two) plain windows owned by this process,
// prints "READY <pid>" once visible, and exits when stdin closes or after 25 s. Test commands on stdin: ACTIVATE, MOVE, SECOND, SMALL,
// CLOSE_FIRST, CLOSE_LAST, REPLACE_FIRST, SHRINK_FIRST, GROW_FIRST. (A closed window can linger off-screen in the window list.) Touches nothing outside its own windows.
import AppKit
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)
let two = CommandLine.arguments.contains("--two")
let app = NSApplication.shared
app.setActivationPolicy(CommandLine.arguments.contains("--regular") ? .regular : .accessory)
func make(_ x: Int, _ y: Int) -> NSWindow {
  let w = NSWindow(contentRect: NSRect(x: x, y: y, width: 400, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
  w.title = "dwwin-fixture"
  w.isReleasedWhenClosed = false
  w.orderFrontRegardless()
  return w
}
var keep = [make(200, 400)]
if two { keep.append(make(700, 400)) }
// stdin: EOF exits; the lines ACTIVATE and MOVE are test commands for the visual smoke (bring to front, move the window)
Thread {
  var b: UInt8 = 0
  var line = ""
  while true {
    let n = read(0, &b, 1)
    if n <= 0 { exit(0) }
    if b == 10 {
      let cmd = line
      line = ""
      DispatchQueue.main.async {
        if cmd == "ACTIVATE" { app.activate(ignoringOtherApps: true) }
        if cmd == "MOVE", let w = keep.first { w.setFrameOrigin(NSPoint(x: 420, y: 500)) }
        // second-window commands for the binding tests: SECOND adds a qualifying window, SMALL a 20x20 one (below the 32 pt floor),
        // CLOSE_FIRST / CLOSE_LAST close a window for good, REPLACE_FIRST closes the first and opens a new one at its place
        if cmd == "SECOND" { keep.append(make(700, 400)) }
        if cmd == "SMALL" {
          let w = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 20, height: 20), styleMask: [.borderless], backing: .buffered, defer: false)
          w.isReleasedWhenClosed = false
          w.orderFrontRegardless()
          keep.append(w)
        }
        // SHRINK_FIRST / GROW_FIRST resize the first window below / back above the 32 pt floor in place
        if cmd == "SHRINK_FIRST", let w = keep.first { w.setContentSize(NSSize(width: 10, height: 10)); w.setFrame(NSRect(x: w.frame.origin.x, y: w.frame.origin.y, width: 20, height: 20), display: true) }
        if cmd == "GROW_FIRST", let w = keep.first { w.setFrame(NSRect(x: w.frame.origin.x, y: w.frame.origin.y, width: 400, height: 300), display: true) }
        if cmd == "CLOSE_FIRST", !keep.isEmpty { keep.removeFirst().close() }
        if cmd == "CLOSE_LAST", !keep.isEmpty { keep.removeLast().close() }
        if cmd == "REPLACE_FIRST", !keep.isEmpty { keep.removeFirst().close(); keep.insert(make(200, 400), at: 0) }
      }
    } else if line.count < 32 { line.append(Character(UnicodeScalar(b))) }
  }
}.start()
DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { print("READY \(getpid())") }
DispatchQueue.main.asyncAfter(deadline: .now() + 25) { exit(0) }
app.run()
_ = keep
