import Foundation

/// The time that iOS gives the app to finish something after it was put away. Whatever needs it holds
/// some. iOS ends an app that holds any when the time is up, or that asks for more then, so all is given
/// back by then. What is still to be finished holds some again once iOS gives time anew.
@MainActor final class Awake {
  /// Asks iOS for time, and gives the number it has there; none when there is no time to have. What it is
  /// given is called when that time is up.
  private let ask: @MainActor @Sendable (@escaping @MainActor () -> Void) -> Int?
  private let giveBack: @MainActor @Sendable (Int) -> Void
  private var isSpent = false
  /// iOS's numbers, by what holds the app awake.
  private var held: [UUID: Int] = [:]
  /// What is to hold the app awake and has no time.
  private var without: Set<UUID> = []

  nonisolated init(
    ask: @escaping @MainActor @Sendable (@escaping @MainActor () -> Void) -> Int?,
    giveBack: @escaping @MainActor @Sendable (Int) -> Void
  ) {
    self.ask = ask
    self.giveBack = giveBack
  }

  /// Holds the app awake until the returned function runs, as far as iOS lets it.
  nonisolated func stay() -> @Sendable () -> Void {
    let hold = UUID()
    DispatchQueue.main.async { self.begin(hold) }
    return { DispatchQueue.main.async { self.end(hold) } }
  }

  /// Takes note that iOS gives time anew, as it does when it shows the app or wakes it.
  func renew() {
    isSpent = false
    let again = without
    without = []
    for hold in again { begin(hold) }
  }

  private func begin(_ hold: UUID) {
    let id = isSpent ? nil : ask { [self] in
      isSpent = true
      // The word may come after the hold ended.
      guard held[hold] != nil else { return }
      end(hold)
      without.insert(hold)
    }
    if let id { held[hold] = id } else { without.insert(hold) }
  }

  private func end(_ hold: UUID) {
    without.remove(hold)
    if let id = held.removeValue(forKey: hold) { giveBack(id) }
  }
}
