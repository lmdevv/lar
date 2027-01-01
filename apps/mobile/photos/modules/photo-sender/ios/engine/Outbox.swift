import CryptoKit
import Foundation

/// The copies of what was picked, until they are sent: a folder for each photo, with the files under
/// their own names. iOS sends files only, and may do so long after the app is gone.
///
/// A photo's folder gets its name once all of it is there, so one that is there is whole.
struct Outbox: Sendable {
  let folder: URL

  init(at folder: URL) throws {
    self.folder = folder

    var attributes: [FileAttributeKey: Any] = [:]
    #if os(iOS)
      // iOS sends while the phone is locked.
      attributes[.protectionKey] = FileProtectionType.completeUntilFirstUserAuthentication
    #endif
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: attributes)

    var folder = folder
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try folder.setResourceValues(values)
  }

  /// A new, empty folder to read a photo into.
  func begin(_ photo: String) throws -> URL {
    let part = partOf(photo)
    try? FileManager.default.removeItem(at: part)
    try FileManager.default.createDirectory(at: part, withIntermediateDirectories: true)
    return part
  }

  /// Keeps what was read; fails when that is nothing.
  func keep(_ photo: String) throws {
    guard try !names(in: partOf(photo)).isEmpty else { throw CocoaError(.fileNoSuchFile) }

    try? FileManager.default.removeItem(at: url(photo))
    try FileManager.default.moveItem(at: partOf(photo), to: url(photo))
  }

  func has(_ photo: String) -> Bool { FileManager.default.fileExists(atPath: url(photo).path) }

  /// The paths of a photo's files, with a Live Photo's still before its clip.
  func paths(of photo: String) throws -> [String] {
    let isClip = { (name: String) in ["mov", "mp4", "m4v"].contains((name as NSString).pathExtension.lowercased()) }

    return try names(in: url(photo))
      .filter { !$0.contains(Outbox.tailMark) }
      .sorted { (isClip($0) ? 1 : 0, $0) < (isClip($1) ? 1 : 0, $1) }
      .map { "\(photo)/\($0)" }
  }

  /// The files of a photo but those at `known`, hashed.
  func files(of photo: String, besides known: Set<String>) throws -> [Kept] {
    try paths(of: photo).filter { !known.contains($0) }.map { path in
      let file = url(path)
      let values = try file.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
      let modified = values.contentModificationDate ?? Date()

      return Kept(
        path: path, name: file.lastPathComponent, bytes: Int64(values.fileSize ?? 0), sha256: try Outbox.hash(file),
        modifiedAt: max(0, Int64(modified.timeIntervalSince1970 * 1000)))
    }
  }

  /// A file with the bytes of `kept` from `offset` on, which is the file itself from the first. Each has a
  /// name of its own, so one that is still made for a step that is void gets in no other's way.
  func rest(of kept: Kept, from offset: Int64) throws -> URL {
    let whole = url(kept.path)
    guard FileManager.default.fileExists(atPath: whole.path) else { throw CocoaError(.fileNoSuchFile) }
    guard offset > 0 else { return whole }

    let rest = url("\(kept.path)\(Outbox.tailMark)\(UUID().uuidString)")
    guard FileManager.default.createFile(atPath: rest.path, contents: nil) else {
      throw CocoaError(.fileWriteOutOfSpace)
    }

    let input = try FileHandle(forReadingFrom: whole)
    let output = try FileHandle(forWritingTo: rest)
    defer {
      try? input.close()
      try? output.close()
    }
    try input.seek(toOffset: UInt64(offset))
    try Outbox.pieces(of: input) { try output.write(contentsOf: $0) }

    return rest
  }

  /// Deletes the parts of a file that were made to be sent.
  func dropRests(of kept: Kept) {
    let photo = url(kept.path).deletingLastPathComponent()
    let name = (kept.path as NSString).lastPathComponent + Outbox.tailMark

    for each in (try? FileManager.default.contentsOfDirectory(atPath: photo.path)) ?? [] where each.hasPrefix(name) {
      try? FileManager.default.removeItem(at: photo.appendingPathComponent(each))
    }
  }

  /// Deletes what `rest` made, and never the file itself.
  func drop(rest: URL) {
    if rest.lastPathComponent.contains(Outbox.tailMark) { try? FileManager.default.removeItem(at: rest) }
  }

  /// Deletes a file, and its photo's folder with the last one.
  func drop(_ kept: Kept) {
    let photo = url(kept.path).deletingLastPathComponent()

    dropRests(of: kept)
    try? FileManager.default.removeItem(at: url(kept.path))
    // It leaves one that is not empty alone.
    rmdir(photo.path)
  }

  func drop(_ photo: String) {
    try? FileManager.default.removeItem(at: partOf(photo))
    try? FileManager.default.removeItem(at: url(photo))
  }

  /// The photos of a person whose copies are here whole.
  func photos(of owner: Owner) -> [String] {
    names.filter { $0.hasPrefix(owner.mark) && !$0.hasSuffix(Outbox.partMark) }.sorted()
  }

  /// Deletes what belongs to none of `photos`, and what was only half read.
  func clean(keeping photos: Set<String>) { clean { photos.contains($0) } }

  /// Deletes what is not `owner`'s. With nil that is everything.
  func clean(keeping owner: Owner?) { clean { name in owner.map { name.hasPrefix($0.mark) } ?? false } }

  private func clean(_ isKept: (String) -> Bool) {
    for name in names where !isKept(name) { try? FileManager.default.removeItem(at: url(name)) }
  }

  private var names: [String] { (try? names(in: folder)) ?? [] }

  private func names(in folder: URL) throws -> [String] {
    try FileManager.default.contentsOfDirectory(atPath: folder.path)
  }

  /// How much room the phone has for files that matter to someone.
  var free: Int64 {
    // A URL remembers what it was asked once.
    var folder = folder
    folder.removeAllCachedResourceValues()
    let values = try? folder.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
    return values?.volumeAvailableCapacityForImportantUsage ?? .max
  }

  private static let tailMark = ".lar-from-"
  private static let partMark = ".part"

  private func url(_ path: String) -> URL { folder.appendingPathComponent(path) }

  private func partOf(_ photo: String) -> URL { url(photo + Outbox.partMark) }

  /// The SHA-256 of a file, which is never in memory whole.
  static func hash(_ file: URL) throws -> String {
    let input = try FileHandle(forReadingFrom: file)
    defer { try? input.close() }
    var hash = SHA256()
    try pieces(of: input) { hash.update(data: $0) }
    return hex(hash.finalize())
  }

  static func hex(_ hash: SHA256.Digest) -> String { hash.map { String(format: "%02x", $0) }.joined() }

  private static func pieces(of file: FileHandle, _ take: (Data) throws -> Void) throws {
    while try autoreleasepool(invoking: {
      guard let piece = try file.read(upToCount: 1 << 20), !piece.isEmpty else { return false }
      try take(piece)
      return true
    }) {}
  }
}
