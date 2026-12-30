// Stands in for scrcpy's window in bar.js: macOS lets a script move only its own windows. Says what scrcpy says when the
// picture appears, then does what a user does with the mouse, two seconds for each step.
import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let screen = NSScreen.screens[0]
let free = screen.visibleFrame
func below(_ x: CGFloat, _ w: CGFloat, _ h: CGFloat) -> NSRect { NSRect(x: free.minX + x, y: free.maxY - 20 - h, width: w, height: h) }

let window = NSWindow(contentRect: below(200, 300, 500), styleMask: [.titled, .resizable, .miniaturizable], backing: .buffered, defer: false)
window.title = "Droidwire test window"
window.collectionBehavior = .fullScreenPrimary
window.isReleasedWhenClosed = false
window.makeKeyAndOrderFront(nil)

let steps: [() -> Void] = [
    { window.setFrame(below(320, 250, 400), display: true) },
    { window.setFrame(NSRect(x: free.minX + 320, y: free.minY, width: 400, height: free.height), display: true) },
    { window.setFrame(NSRect(x: free.maxX - 400, y: free.minY, width: 400, height: free.height), display: true) },
    { window.setFrame(below(200, 300, 500), display: true) },
    { window.miniaturize(nil) },
    { window.deminiaturize(nil) },
    { window.toggleFullScreen(nil) },
    { window.toggleFullScreen(nil) },
]
for (i, step) in steps.enumerated() {
    DispatchQueue.main.asyncAfter(deadline: .now() + 2 * Double(i + 1), execute: step)
}
print("INFO: Texture (stand-in): 300x500")
fflush(stdout)
app.run()
