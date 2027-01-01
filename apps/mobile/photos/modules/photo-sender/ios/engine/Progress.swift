import Foundation

/// How the sending goes, as the app shows it. What a person picked as one photo counts once, also a
/// Live Photo with its two files.
struct Progress: Codable, Equatable {
  /// A photo that is on its way or was not sent.
  struct Photo: Codable, Equatable {
    let id: String
    let name: String
    /// The part of it that the server has; null while it waits.
    var share: Double?
    /// Why it was not sent; null for one that is on its way.
    var reason: Reason?
    var message: String?
  }

  var total = 0
  var uploaded = 0
  var had = 0
  var restored = 0
  var failed = 0
  /// How many of those that failed may go through when they are tried again.
  var again = 0
  /// How many can still get there, by themselves or when they are tried again.
  var waiting = 0
  /// The part that is through of the photos that did not fail, from 0 to 1.
  var share = 0.0
  /// Whether photos are on their way.
  var going = false
  /// Whether the server is out of reach. They go on by themselves once it is back.
  var away = false
  /// The first of those on their way.
  var left: [Photo] = []
  /// The first of those that failed.
  var failures: [Photo] = []

  /// The most photos that are named in a list.
  static let named = 200

  init() {}

  /// - Parameter sent: How many bytes of a file iOS sent in its task, by the file's ID.
  init(_ items: [Item], sent: [String: Int64], isAway: Bool) {
    var order: [String] = []
    var files: [String: [Item]] = [:]

    for item in items {
      if files[item.photo] == nil { order.append(item.photo) }
      files[item.photo, default: []].append(item)
    }

    var through = 0.0

    for photo in order {
      let parts = files[photo] ?? []
      let name = parts.first?.name ?? ""

      if parts.contains(where: { !$0.isOver }) {
        let share = Progress.share(of: parts, sent)
        through += share ?? 0
        waiting += 1
        if left.count < Progress.named { left.append(Photo(id: photo, name: name, share: share)) }
      } else if let trouble = Progress.trouble(of: parts) {
        failed += 1
        if trouble.again { again += 1 }
        if failures.count < Progress.named {
          failures.append(Photo(id: photo, name: name, reason: trouble.reason, message: trouble.message))
        }
      } else {
        through += 1
        switch Progress.outcome(of: parts) {
        case .uploaded: uploaded += 1
        case .had: had += 1
        case .restored: restored += 1
        }
      }
    }

    total = order.count
    waiting += again
    share = total == failed ? 0 : through / Double(total - failed)
    going = uploaded + had + restored + failed < total
    away = isAway && going
  }

  /// Why a photo was not sent. Of a Live Photo's two troubles it is the one that trying again can help.
  private static func trouble(of parts: [Item]) -> Trouble? {
    let troubles = parts.compactMap(\.trouble)
    return troubles.first(where: \.again) ?? troubles.first
  }

  /// A Live Photo of which one file is new was uploaded.
  private static func outcome(of parts: [Item]) -> Outcome {
    let outcomes = parts.compactMap { part -> Outcome? in
      if case .done(let outcome) = part.stage { return outcome }
      return nil
    }
    return outcomes.contains(.uploaded) ? .uploaded : outcomes.contains(.restored) ? .restored : .had
  }

  private static func share(of parts: [Item], _ sent: [String: Int64]) -> Double? {
    let bytes = parts.reduce(0) { $0 + ($1.kept?.bytes ?? 0) }
    let arrived = parts.reduce(0) { sum, part in
      sum + min(part.kept?.bytes ?? 0, part.arrived + (sent[part.id] ?? 0))
    }
    return bytes == 0 || arrived == 0 ? nil : Double(arrived) / Double(bytes)
  }
}

/// How it goes, with what the app needs to show it to no one else and never an older one after a newer.
struct Told: Codable, Equatable {
  /// The session that was there as it was told, by the ID in its token. None while nobody is signed in.
  let session: String?
  /// Goes up each time.
  let nth: Int
  let progress: Progress
}
