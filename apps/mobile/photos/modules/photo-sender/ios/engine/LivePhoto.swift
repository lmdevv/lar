import Foundation
import UniformTypeIdentifiers

/// The folder in which the phone hands over a Live Photo.
enum LivePhoto {
  /// The phone gave only a part of it, as when the other is in iCloud and there is no network.
  struct NotWhole: Error {}

  /// Its stills and clips among the folder's `files`, each with the name to send it under: one of each as a
  /// rule, and all there are of more. Without one of each it fails, so that nobody takes the still alone for
  /// the whole.
  ///
  /// - Parameter name: What the person knows it by. The folder has names of the phone's own, which are the
  ///   same for every Live Photo that was edited.
  static func parts(of files: [URL], named name: String?) throws -> [(file: URL, name: String)] {
    let (stills, clips) = (files.filter { isA(.image, $0) }, files.filter { isA(.movie, $0) })
    guard !stills.isEmpty, !clips.isEmpty else { throw NotWhole() }

    let known = name.map(stem) ?? ""
    var taken: Set<String> = []

    return (stills + clips).map { file in
      let stem = known.isEmpty ? stem(file.lastPathComponent) : known
      var (name, nth) = ("\(stem).\(file.pathExtension)", 1)
      // A second still or clip with the same ending gets a number.
      while !taken.insert(name.lowercased()).inserted {
        nth += 1
        name = "\(stem) \(nth).\(file.pathExtension)"
      }
      return (file, name)
    }
  }

  private static func isA(_ kind: UTType, _ file: URL) -> Bool {
    UTType(filenameExtension: file.pathExtension)?.conforms(to: kind) == true
  }

  /// A name without the ending it may have, and as a file may be called. It is empty when nothing is left.
  private static func stem(_ name: String) -> String {
    let file = URL(fileURLWithPath: "/").appendingPathComponent(name.replacingOccurrences(of: "/", with: "-"))
    let bare = isA(.image, file) || isA(.movie, file) ? file.deletingPathExtension() : file
    var stem = bare.lastPathComponent.drop { $0 == "." || $0 == "/" }

    // A file's name has 255 bytes at the most. This leaves room for a number, the ending, and the sender's mark.
    while stem.utf8.count > 120 { stem.removeLast() }
    return String(stem)
  }
}
