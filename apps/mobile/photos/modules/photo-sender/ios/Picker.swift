import PhotosUI
import UniformTypeIdentifiers

/// iOS's own picker, one at a time. It runs outside of the app and hands over only what the person chose,
/// so the app asks for no permission.
@MainActor
final class Picker: NSObject, PHPickerViewControllerDelegate {
  private static var isOpen = false
  /// How often, and how far apart in nanoseconds, it looks whether a screen is free.
  private static let looks = 20
  private static let apart: UInt64 = 100_000_000

  private var finish: ((Result<[LibraryPick], Error>) -> Void)?
  private var wasShown = false

  /// Shows the picker, and gives what was picked. That is nothing while another one is open.
  /// - Parameter top: The screen over all others.
  static func pick(over top: @MainActor () -> UIViewController?) async throws -> [LibraryPick] {
    guard !isOpen else { return [] }
    isOpen = true
    defer { isOpen = false }

    return try await Picker().pick(over: try await free(top))
  }

  /// The top screen once it can show the picker: iOS ignores one while another comes or goes.
  private static func free(_ top: @MainActor () -> UIViewController?) async throws -> UIViewController {
    for _ in 0..<looks {
      if let screen = top(), screen.view.window != nil, screen.presentedViewController == nil,
        !screen.isBeingPresented, !screen.isBeingDismissed
      {
        return screen
      }
      try await Task.sleep(nanoseconds: apart)
    }
    throw NotShown()
  }

  private func pick(over screen: UIViewController) async throws -> [LibraryPick] {
    try await withCheckedThrowingContinuation { continuation in
      finish = { continuation.resume(with: $0) }
      open(over: screen)
    }
  }

  /// Opens the picker and leaves it to iOS alone, which keeps it on the screen until it answered and we take
  /// it off. Held by anyone else, one that iOS dropped would stay, and `watch` would wait for it for good.
  private func open(over screen: UIViewController) {
    var configuration = PHPickerConfiguration()
    // The file as the library has it. By default iOS would turn a HEIC or a HEVC film into another. What
    // was changed in Photos, if only its date, still comes as a new file that iOS makes of it.
    configuration.preferredAssetRepresentationMode = .current
    configuration.selectionLimit = 0
    configuration.selection = .ordered

    let picker = PHPickerViewController(configuration: configuration)
    picker.delegate = self

    screen.present(picker, animated: true) { self.wasShown = true }
    // A swipe down ends it without asking the picker.
    picker.presentationController?.delegate = self
    watch(picker)
  }

  /// Ends the wait for a picker that iOS let go of without a word, as one that it never showed, that was
  /// flicked down while it came up, or whose screen went from under it. None of them can answer any more.
  /// One that only left the screen may, so that ends nothing.
  private func watch(_ picker: PHPickerViewController) {
    Task { [weak picker] in
      while finish != nil {
        if picker == nil { end(wasShown ? .success([]) : .failure(NotShown())) }
        try? await Task.sleep(nanoseconds: Picker.apart)
      }
    }
  }

  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    picker.dismiss(animated: true)
    end(.success(results.map { LibraryPick($0.itemProvider) }))
  }

  private func end(_ how: Result<[LibraryPick], Error>) {
    finish?(how)
    finish = nil
  }
}

extension Picker: UIAdaptivePresentationControllerDelegate {
  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { end(.success([])) }
}

/// A photo or video as the picker hands it over.
struct LibraryPick: Pick, @unchecked Sendable {
  struct NotHanded: Error {}

  private let provider: NSItemProvider

  init(_ provider: NSItemProvider) { self.provider = provider }

  var name: String { provider.suggestedName ?? "Photo" }

  func read(into folder: URL) async throws {
    if provider.hasItemConformingToTypeIdentifier(LibraryPick.livePhoto) { return try await readLivePhoto(into: folder) }

    // The library's own file comes first, and those that iOS would make of it after.
    let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
    guard let type = types.first(where: { $0.conforms(to: .image) || $0.conforms(to: .movie) }) else {
      throw NotHanded()
    }

    try await hand(over: type.identifier) { try LibraryPick.copy($0, into: folder, as: $0.lastPathComponent) }
  }

  /// The type of a folder with the two files of a Live Photo.
  private static let livePhoto = "com.apple.live-photo-bundle"

  /// Reads the files of a Live Photo from its folder, as iOS leaves the copies it makes for a `PHLivePhoto`
  /// in the app's own files for good.
  private func readLivePhoto(into folder: URL) async throws {
    try await hand(over: LibraryPick.livePhoto) { bundle in
      let files = try FileManager.default.contentsOfDirectory(at: bundle, includingPropertiesForKeys: nil)
      for (file, name) in try LivePhoto.parts(of: files, named: provider.suggestedName) {
        try LibraryPick.copy(file, into: folder, as: name)
      }
    }
  }

  /// Has iOS make a file of a type, and gives what `take` makes of it. iOS deletes its file after that.
  private func hand<Taken: Sendable>(
    over type: String, _ take: @escaping @Sendable (URL) throws -> Taken
  ) async throws -> Taken {
    try await withCheckedThrowingContinuation { continuation in
      _ = provider.loadFileRepresentation(forTypeIdentifier: type) { file, error in
        continuation.resume(
          with: Result {
            guard let file else { throw error ?? NotHanded() }
            return try take(file)
          })
      }
    }
  }

  private static func copy(_ file: URL, into folder: URL, as name: String) throws {
    try FileManager.default.copyItem(at: file, to: folder.appendingPathComponent(name))
  }
}
