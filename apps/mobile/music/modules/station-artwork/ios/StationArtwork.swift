import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

enum StationArtwork {
  private enum Failure: Error {
    case invalidImage
    case encodingFailed
    case tooLarge
  }

  static func dataURL(for url: URL) throws -> String {
    guard url.isFileURL else { throw Failure.invalidImage }
    let bytes = try Data(contentsOf: url, options: .alwaysMapped)
    let largestEdge = 256
    let maxAspectRatioAtFullSize = 4
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: largestEdge * maxAspectRatioAtFullSize,
      kCGImageSourceShouldCacheImmediately: true,
    ]
    // SAFETY: ImageIO's data, string and dictionary parameters bridge directly to Foundation.
    let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
    guard let source = CGImageSourceCreateWithData(bytes as CFData, sourceOptions),
      let type = CGImageSourceGetType(source) as String?,
      hasEndMarker(bytes, type: type),
      let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
      CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete
    else {
      throw Failure.invalidImage
    }

    let edge = min(image.width, image.height)
    let crop = CGRect(
      x: (image.width - edge) / 2, y: (image.height - edge) / 2, width: edge, height: edge)
    guard let square = image.cropping(to: crop) else { throw Failure.invalidImage }

    let opaque = [CGImageAlphaInfo.none, .noneSkipFirst, .noneSkipLast].contains(image.alphaInfo)
    let formats: [UTType] = type == UTType.png.identifier && !opaque ? [.png, .jpeg] : [.jpeg]
    for format in formats {
      for size in [largestEdge, 160, 96] {
        let data = try encode(square, size: size, format: format)
        if data.utf8.count <= 32 * 1024 { return data }
      }
    }
    throw Failure.tooLarge
  }

  // ImageIO can report statusComplete for truncated files and return a blank thumbnail.
  private static func hasEndMarker(_ bytes: Data, type: String) -> Bool {
    let marker: Data
    switch type {
    case UTType.png.identifier: marker = Data([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])
    case UTType.jpeg.identifier: marker = Data([0xff, 0xd9])
    default: return false
    }
    return bytes.range(of: marker, options: .backwards) != nil
  }

  private static func encode(_ square: CGImage, size: Int, format: UTType) throws -> String {
    let alpha: CGImageAlphaInfo = format == .png ? .premultipliedLast : .noneSkipLast
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
      let context = CGContext(
        data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
        space: space, bitmapInfo: alpha.rawValue)
    else {
      throw Failure.encodingFailed
    }

    let bounds = CGRect(x: 0, y: 0, width: size, height: size)
    if format == .jpeg {
      context.setFillColor(gray: 0, alpha: 1)
      context.fill(bounds)
    }
    context.interpolationQuality = .high
    context.draw(square, in: bounds)

    let bytes = NSMutableData()
    // SAFETY: ImageIO accepts the bridged Foundation string, mutable data and quality dictionary.
    guard let image = context.makeImage(),
      let destination = CGImageDestinationCreateWithData(bytes, format.identifier as CFString, 1, nil)
    else {
      throw Failure.encodingFailed
    }
    let quality = [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary
    CGImageDestinationAddImage(destination, image, format == .jpeg ? quality : nil)
    guard CGImageDestinationFinalize(destination) else { throw Failure.encodingFailed }

    let prefix = format == .png ? "data:image/png;base64," : "data:image/jpeg;base64,"
    return prefix + bytes.base64EncodedString()
  }
}
