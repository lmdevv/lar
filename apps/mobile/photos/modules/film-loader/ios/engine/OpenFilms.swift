import Foundation

/// The films JavaScript has open, each by a name that says nothing of it: iOS and the player write
/// the address of what they play into their errors and logs, and the real one opens the photo.
final class OpenFilms<Loader: AnyObject>: @unchecked Sendable {
  /// Where a film is now, and how many addresses it had before.
  struct Place: Equatable {
    let address: URL
    let turn: Int
  }

  /// The scheme iOS asks the app for a film by, since it loads `http` ones itself.
  private static var scheme: String { "lar-film" }

  private let lock = NSLock()
  private var places: [String: Place] = [:]
  private var loaders: [String: NSHashTable<Loader>] = [:]

  /// Opens a film, and answers its name, which is an address only this app knows.
  func open(_ address: URL) -> String {
    let film = "\(Self.scheme)://\(UUID().uuidString.lowercased())"

    lock.withLock { places[film] = Place(address: address, turn: 0) }

    return film
  }

  /// A loader of the film, as the player asks for one; nil for what is no open film.
  func load(_ film: String, with make: (Place) -> Loader) -> Loader? {
    lock.withLock {
      guard let place = places[film] else { return nil }

      let loader = make(place)
      let all = loaders[film] ?? .weakObjects()

      all.add(loader)
      loaders[film] = all

      return loader
    }
  }

  /// Gives a film its next address, and answers what loads it now.
  func move(_ film: String, to place: Place) -> [Loader] {
    lock.withLock {
      guard let now = places[film], place.turn > now.turn else { return [] }

      places[film] = place

      return loaders[film]?.allObjects ?? []
    }
  }

  /// Forgets a film and its address. A player that still has it goes on at the address it has.
  func close(_ film: String) {
    lock.withLock {
      places[film] = nil
      loaders[film] = nil
    }
  }
}
