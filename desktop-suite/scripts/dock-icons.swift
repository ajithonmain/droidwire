// Draws the Dock pictures of the desktop and the mirror from the app's own icon: the same face on a monitor and on a phone.
// Usage: swift scripts/dock-icons.swift <icon.png, 256 or larger> <folder>. Writes desktop.png and mirror.png.
// The pictures are kept in icons/dock, so this is only needed after changing the icon.
import AppKit

let args = CommandLine.arguments
guard args.count == 3, let icon = NSImage(contentsOfFile: args[1]) else { fatalError("usage: dock-icons.swift <icon.png> <folder>") }
let size: CGFloat = 512
let unit = size / 256
let green = NSColor(srgbRed: 0x16 / 255, green: 0xC7 / 255, blue: 0x5B / 255, alpha: 1)

/// The coordinates are those of the 256 pixel icon, from its lower left corner.
func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> NSRect { NSRect(x: x * unit, y: y * unit, width: w * unit, height: h * unit) }

func picture(_ name: String, _ device: () -> NSRect) throws {
    let map = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size), pixelsHigh: Int(size), bitsPerSample: 8, samplesPerPixel: 4,
                               hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: map)
    NSGraphicsContext.current!.imageInterpolation = .high
    let plate = NSBezierPath(roundedRect: rect(25, 25, 206, 206), xRadius: 46 * unit, yRadius: 46 * unit)
    NSGradient(starting: NSColor(white: 0.10, alpha: 1), ending: NSColor(white: 0.03, alpha: 1))!.draw(in: plate, angle: -90)
    green.setStroke()
    green.setFill()
    let face = device()
    // The face without the plate around it
    let from = NSRect(x: 52 / 256 * icon.size.width, y: 48 / 256 * icon.size.height, width: 152 / 256 * icon.size.width, height: 160 / 256 * icon.size.height)
    icon.draw(in: face, from: from, operation: .lighten, fraction: 1)
    NSGraphicsContext.restoreGraphicsState()
    try map.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: args[2]).appendingPathComponent(name))
}

func outline(_ r: NSRect, _ radius: CGFloat) {
    let path = NSBezierPath(roundedRect: r, xRadius: radius * unit, yRadius: radius * unit)
    path.lineWidth = 9 * unit
    path.stroke()
}

try picture("desktop.png") {
    outline(rect(46, 88, 164, 114), 14)
    NSBezierPath(rect: rect(118, 62, 20, 24)).fill()
    NSBezierPath(roundedRect: rect(88, 54, 80, 9), xRadius: 4.5 * unit, yRadius: 4.5 * unit).fill()
    return rect(87, 101, 82, 86)
}
try picture("mirror.png") {
    outline(rect(77, 42, 102, 172), 20)
    NSBezierPath(roundedRect: rect(114, 54, 28, 6), xRadius: 3 * unit, yRadius: 3 * unit).fill()
    return rect(89, 90, 78, 82)
}
