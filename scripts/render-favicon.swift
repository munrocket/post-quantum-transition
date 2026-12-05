import AppKit
import Foundation

func render(size: Int, path: String) {
  let s = CGFloat(size)
  let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: size,
    pixelsHigh: size,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
  )!
  rep.size = NSSize(width: s, height: s)

  NSGraphicsContext.saveGraphicsState()
  let ctx = NSGraphicsContext(bitmapImageRep: rep)!
  ctx.imageInterpolation = .high
  NSGraphicsContext.current = ctx
  let cg = ctx.cgContext

  cg.clear(CGRect(x: 0, y: 0, width: s, height: s))

  let cx = s / 2
  let cy = s / 2
  let radius = s * (28.0 / 64.0)
  let stroke = max(1.5, s * (5.0 / 64.0))
  let disc = CGRect(x: cx - radius, y: cy - radius, width: radius * 2, height: radius * 2)

  // Black background inside the circle
  cg.setFillColor(NSColor.black.cgColor)
  cg.fillEllipse(in: disc)

  // Teal ring
  cg.setStrokeColor(
    NSColor(calibratedRed: 62 / 255, green: 215 / 255, blue: 194 / 255, alpha: 1).cgColor
  )
  cg.setLineWidth(stroke)
  cg.strokeEllipse(in: disc.insetBy(dx: stroke / 2, dy: stroke / 2))

  // PQ label
  let fontSize = s * (22.0 / 64.0)
  let font = NSFont.systemFont(ofSize: fontSize, weight: .bold)
  let attrs: [NSAttributedString.Key: Any] = [
    .font: font,
    .foregroundColor: NSColor(white: 0.95, alpha: 1),
  ]
  let text = NSString(string: "PQ")
  let textSize = text.size(withAttributes: attrs)
  text.draw(
    at: NSPoint(x: cx - textSize.width / 2, y: cy - textSize.height / 2 - s * 0.015),
    withAttributes: attrs
  )

  NSGraphicsContext.restoreGraphicsState()

  guard let png = rep.representation(using: .png, properties: [:]) else {
    fputs("png encode failed\n", stderr)
    exit(1)
  }
  try! png.write(to: URL(fileURLWithPath: path))
}

let outDir = CommandLine.arguments[1]
for size in [16, 32, 48, 128] {
  render(size: size, path: "\(outDir)/favicon-\(size).png")
}
print("rendered into \(outDir)")
