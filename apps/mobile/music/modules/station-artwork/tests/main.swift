import CoreGraphics
import Foundation
import ImageIO

let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let covers = root.appendingPathComponent("apps/media/src/testing/fixtures/covers")

func thumbnail(_ url: URL) throws -> CGImage {
  let result = try StationArtwork.dataURL(for: url)
  let parts = result.split(separator: ",")
  // SAFETY: ImageIO accepts Foundation data bridged to CFData.
  guard result.utf8.count <= 32 * 1024, parts.count == 2,
    let bytes = Data(base64Encoded: String(parts[1])),
    let source = CGImageSourceCreateWithData(bytes as CFData, nil),
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
  else { fatalError("Invalid artwork for \(url.lastPathComponent)") }

  let prefix = bytes.starts(with: [0xff, 0xd8, 0xff]) ? "data:image/jpeg;base64" : "data:image/png;base64"
  precondition(parts[0] == prefix && image.width == image.height && image.width <= 256)
  print("\(url.lastPathComponent) → \(image.width) × \(image.height), \(result.utf8.count) bytes")
  return image
}

func pixel(_ image: CGImage, x: Int, y: Int) -> (red: UInt8, green: UInt8, alpha: UInt8) {
  guard let sample = image.cropping(to: CGRect(x: x, y: y, width: 1, height: 1)),
    let rgb = CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
    let bytes = rgb.data?.assumingMemoryBound(to: UInt8.self)
  else { fatalError("Cannot sample artwork") }
  rgb.draw(sample, in: CGRect(x: 0, y: 0, width: 1, height: 1))
  return (bytes[0], bytes[1], bytes[3])
}

let icon = try thumbnail(root.appendingPathComponent("apps/mobile/music/assets/images/icon.png"))
precondition(icon.width == 256)
_ = try thumbnail(covers.appendingPathComponent("fine-text.jpg"))

let logo = try thumbnail(covers.appendingPathComponent("transparent.png"))
precondition(pixel(logo, x: 0, y: 0).alpha == 0)
precondition(pixel(logo, x: logo.width / 2, y: logo.height / 2).alpha == 255)

let rotated = try thumbnail(covers.appendingPathComponent("rotated.jpg"))
let corner = pixel(rotated, x: 12, y: 12)
precondition(corner.red > 200 && corner.green < 50)
precondition(pixel(rotated, x: 56, y: 12).green > 200)

for url in [covers.appendingPathComponent("animated.gif"), root.appendingPathComponent("package.json")] {
  precondition((try? StationArtwork.dataURL(for: url)) == nil)
}

let partial = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
defer { try? FileManager.default.removeItem(at: partial) }
for name in ["transparent.png", "fine-text.jpg"] {
  let bytes = try Data(contentsOf: covers.appendingPathComponent(name))
  try bytes.prefix(bytes.count / 2).write(to: partial)
  precondition((try? StationArtwork.dataURL(for: partial)) == nil, "Accepted truncated \(name)")
}
