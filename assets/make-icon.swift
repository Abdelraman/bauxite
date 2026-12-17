// Draws the Bauxite app icon (1024×1024 PNG with a transparent margin) to the
// path given as the first argument. Same design as icon.svg, drawn with
// CoreGraphics because macOS's SVG renderers flatten transparency to white.
//   swift assets/make-icon.swift assets/icon.png && npx tauri icon assets/icon.png
import AppKit

let size = 1024
let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "icon.png"
let cs = CGColorSpace(name: CGColorSpace.sRGB)!
let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                    space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
ctx.clear(CGRect(x: 0, y: 0, width: size, height: size))
// Work top-down like the SVG. (Shadow offsets ignore this flip: negative y is down.)
ctx.translateBy(x: 0, y: CGFloat(size))
ctx.scaleBy(x: 1, y: -1)

func rgb(_ hex: UInt32, _ a: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255,
            blue: CGFloat(hex & 0xff) / 255, alpha: a)
}

// Tile: the macOS icon grid's 824px rounded square.
let tile = CGRect(x: 100, y: 100, width: 824, height: 824)
let tilePath = CGPath(roundedRect: tile, cornerWidth: 185, cornerHeight: 185, transform: nil)
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -10), blur: 28, color: rgb(0x000000, 0.20))
ctx.addPath(tilePath)
ctx.setFillColor(rgb(0xffffff))
ctx.fillPath()
ctx.restoreGState()

ctx.saveGState()
ctx.addPath(tilePath)
ctx.clip()
let bg = CGGradient(colorsSpace: cs, colors: [rgb(0xffffff), rgb(0xf1f0ec)] as CFArray, locations: [0, 1])!
ctx.drawLinearGradient(bg, start: CGPoint(x: 0, y: 100), end: CGPoint(x: 0, y: 924), options: [])
ctx.restoreGState()
ctx.addPath(tilePath)
ctx.setStrokeColor(rgb(0x000000, 0.06))
ctx.setLineWidth(1)
ctx.strokePath()

// The ore, from the 32-unit mark, scaled to fill most of the tile.
let k: CGFloat = 24, cx: CGFloat = 512, cy: CGFloat = 512
func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: cx + (x - 16) * k, y: cy + (y - 16) * k) }
func poly(_ pts: [CGPoint]) -> CGPath {
    let path = CGMutablePath()
    path.addLines(between: pts)
    path.closeSubpath()
    return path
}
let ore = poly([p(9, 4), p(23, 3), p(30, 14), p(25, 28), p(10, 29), p(2, 17)])

ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -16), blur: 36, color: rgb(0x8a140b, 0.30))
ctx.addPath(ore)
ctx.setFillColor(rgb(0xff2d20))
ctx.fillPath()
ctx.restoreGState()

ctx.saveGState()
ctx.addPath(ore)
ctx.clip()
let red = CGGradient(colorsSpace: cs, colors: [rgb(0xff5a45), rgb(0xff2d20), rgb(0xc81d12)] as CFArray,
                     locations: [0, 0.55, 1])!
ctx.drawLinearGradient(red, start: p(2, 3), end: p(30, 29), options: [])
for (pts, color) in [
    ([p(9, 4), p(16, 14), p(23, 3)], rgb(0xffffff, 0.32)),
    ([p(16, 14), p(30, 14), p(25, 28)], rgb(0x000000, 0.16)),
    ([p(2, 17), p(16, 14), p(10, 29)], rgb(0x000000, 0.08)),
] {
    ctx.addPath(poly(pts))
    ctx.setFillColor(color)
    ctx.fillPath()
}
ctx.restoreGState()
ctx.addPath(ore)
ctx.setStrokeColor(rgb(0xffffff, 0.18))
ctx.setLineWidth(6)
ctx.setLineJoin(.round)
ctx.strokePath()

let rep = NSBitmapImageRep(cgImage: ctx.makeImage()!)
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
print("wrote \(out)")
