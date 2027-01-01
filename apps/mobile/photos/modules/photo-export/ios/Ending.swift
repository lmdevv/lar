import Foundation

/// iOS let go of the share sheet before it was on the screen, as one whose screen goes as it comes.
struct NotShown: Error {}

/// iOS neither showed the share sheet nor let go of it.
struct NeverCame: Error {}

/// Says once how a share sheet ended. Whatever holds the sheet holds this too, so it says so at the
/// latest as the sheet is let go of. That is how iOS tells of a sheet it will not show: it keeps one
/// that it is still to show, however long that takes, and lets go in silence of any other.
final class Ending {
  /// Whether the person saw the sheet, which makes letting go of it a plain end.
  private(set) var isShown = false

  private var tell: ((Result<Void, Error>) -> Void)?

  init(_ tell: @escaping (Result<Void, Error>) -> Void) { self.tell = tell }

  deinit { end(isShown ? .success(()) : .failure(NotShown())) }

  /// Whether the sheet is neither on the screen nor at its end.
  var isAwaited: Bool { tell != nil && !isShown }

  /// The sheet is on the screen. Answers whether it may stay: one that ended has no files any more.
  func show() -> Bool {
    guard tell != nil else { return false }

    isShown = true

    return true
  }

  func end(_ how: Result<Void, Error> = .success(())) {
    let tell = tell

    self.tell = nil
    tell?(how)
  }
}

/// What to do about a sheet that iOS was asked for and that is not on the screen yet.
enum Awaited: Equatable {
  /// It may still come. A first one takes iOS some seconds.
  case wait
  /// Its screen went, so it has nowhere to come to.
  case end
  /// Nothing came of it for so long that the person is told, and a late one is closed.
  case giveUp

  /// How long the person waits for a sheet at most, in seconds.
  static let patience: TimeInterval = 30

  /// - Parameters:
  ///   - isComing: Whether iOS has begun to show it.
  ///   - hasScreen: Whether the screen it goes over is still there.
  static func after(_ waited: TimeInterval, isComing: Bool, hasScreen: Bool) -> Awaited {
    if isComing { return .wait }

    if !hasScreen { return .end }

    return waited < patience ? .wait : .giveUp
  }
}

/// How often a sheet is asked for that iOS lets go of unseen.
let mostAsks = 3

/// Asks for a sheet until iOS shows one, which is over the next screen each time.
@MainActor
func untilShown(_ ask: () async throws -> Void) async throws {
  for asked in 1...mostAsks {
    do {
      return try await ask()
    } catch is NotShown where asked < mostAsks {
      continue
    }
  }
}
