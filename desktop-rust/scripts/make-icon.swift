// Draws the icon files from the square artwork, which has white corners and no margin.
//   swift scripts/make-icon.swift <artwork.png, 1024 px> icons
// The artwork is the largest picture in ../electron-old/desktop/build/icon.icns (iconutil -c iconset).
// The Dock expects an 824 px tile in the middle of 1024 px, with transparent corners. Run it only when the artwork changes.
import AppKit

let art = NSImage(contentsOfFile: CommandLine.arguments[1])!
let out = CommandLine.arguments[2]

/// `margin` is the empty part on each side, as a share of the whole.
func draw(_ px: Int, margin: CGFloat) -> Data {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
                               isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    NSGraphicsContext.current!.imageInterpolation = .high
    let tile = NSRect(x: 0, y: 0, width: px, height: px).insetBy(dx: CGFloat(px) * margin, dy: CGFloat(px) * margin)
    NSBezierPath(roundedRect: tile, xRadius: tile.width * 0.225, yRadius: tile.width * 0.225).addClip()
    // Slightly enlarged, so that the artwork's own rounded edge and white corners fall outside the tile
    let side = art.size.width
    let middle = NSRect(x: 0, y: 0, width: side, height: side).insetBy(dx: side * 0.04, dy: side * 0.04)
    art.draw(in: tile, from: middle, operation: .copy, fraction: 1)
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

let set = FileManager.default.temporaryDirectory.appendingPathComponent("droidwire-\(getpid()).iconset")
try FileManager.default.createDirectory(at: set, withIntermediateDirectories: true)
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let name = "icon_\(size)x\(size)\(scale == 2 ? "@2x" : "").png"
        try draw(size * scale, margin: 100.0 / 1024).write(to: set.appendingPathComponent(name))
    }
}
let pack = try Process.run(URL(fileURLWithPath: "/usr/bin/iconutil"), arguments: ["-c", "icns", set.path, "-o", "\(out)/icon.icns"])
pack.waitUntilExit()
try FileManager.default.removeItem(at: set)
try draw(32, margin: 100.0 / 1024).write(to: URL(fileURLWithPath: "\(out)/icon.png"))
try draw(64, margin: 0).write(to: URL(fileURLWithPath: "\(out)/drag.png")) // follows the pointer, so it needs no margin
exit(pack.terminationStatus)
