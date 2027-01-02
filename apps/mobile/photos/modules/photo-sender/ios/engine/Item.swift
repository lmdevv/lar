import CryptoKit
import Foundation

/// A person of one server: whose vault a file goes into.
struct Owner: Codable, Hashable {
  /// Where the server's core answers, which has its accounts. It stays the same when the person comes
  /// to the server by another of its addresses.
  let core: String
  let userId: String

  init(core: String, userId: String) {
    self.core = normal(core)
    self.userId = userId
  }

  /// What the names of this person's photos begin with, so a copy says whose it is by itself.
  var mark: String { String(Outbox.hex(SHA256.hash(data: Data("\(core)|\(userId)".utf8))).prefix(16)) + "-" }
}

/// What became of a file that is in the vault.
enum Outcome: String, Codable {
  case uploaded
  /// The vault had it already.
  case had
  /// It was in the trash, and is out of it.
  case restored
}

/// Where a file is on its way into the vault. Each stage but `reading` is enough to go on from after
/// the app was ended, so a step is written down before the next one begins.
enum Stage: Codable, Equatable {
  /// Not in the outbox yet, or there and not hashed.
  case reading
  /// In the outbox, and the server was not asked to take it.
  case ready
  /// The server has an upload for it, and is to say how far that is.
  case asking
  /// The server has the bytes before `from`.
  case open(from: Int64)
  /// iOS has the rest from `from` on, with a token that ends at `tokenEnds`.
  case sending(from: Int64, tokenEnds: Date)
  case done(Outcome)
  case failed(Trouble)
}

/// A file as the outbox has it.
struct Kept: Codable, Equatable {
  /// Its path inside the outbox.
  let path: String
  let name: String
  let bytes: Int64
  let sha256: String
  /// When it was last changed, in milliseconds since 1970.
  let modifiedAt: Int64
}

/// What to do next for a file.
enum Step: Equatable {
  case start
  case ask
  /// Gives iOS the file from this byte on.
  case send(from: Int64)
}

/// One file on its way, and the rules of that way. Nothing here sends, waits, or reads a clock.
struct Item: Codable, Equatable {
  let id: String
  let owner: Owner
  /// What the person picked, which a Live Photo's two files share.
  let photo: String
  /// Where it is in line.
  let place: Double
  /// What it is called until it is read.
  var name: String
  var kept: Kept?
  var stage = Stage.reading
  /// What the server calls its upload.
  var uploadId: String?
  /// Counts the tasks that iOS was given for it, so that what an older one says is known as such.
  var attempt = 0
  /// The most bytes the server had since the upload was last started.
  var most: Int64 = -1
  /// How often it failed since the server last had more of it.
  var tries = 0
  /// How often nobody answered since somebody last did.
  var aways = 0
  /// How often something else than Lar answered since the server last had more of it.
  var doubts = 0
  /// What that comes to if it goes on while Lar is there.
  var doubted: Trouble?
  /// How often the upload was started again.
  var restarts = 0
  /// Nothing is done for it before this.
  var waitsUntil: Date?

  init(id: String = UUID().uuidString, owner: Owner, photo: String, place: Double, name: String) {
    self.id = id
    self.owner = owner
    self.photo = photo
    self.place = place
    self.name = name
  }

  /// Whether it is in the vault, or will not get there by itself.
  var isOver: Bool {
    switch stage {
    case .done, .failed: return true
    default: return false
    }
  }

  /// Whether iOS has it, which sends it also without the app.
  var isWithSystem: Bool {
    if case .sending = stage { return true }
    return false
  }

  var isInVault: Bool {
    if case .done = stage { return true }
    return false
  }

  var trouble: Trouble? {
    if case .failed(let trouble) = stage { return trouble }
    return nil
  }

  /// Whether the server may hold an unfinished upload of it.
  var isOpen: Bool { !isOver && uploadId != nil }

  /// How many bytes the server has for sure.
  var arrived: Int64 {
    switch stage {
    case .open(let from), .sending(let from, _): return from
    case .done: return kept?.bytes ?? 0
    default: return max(0, most)
    }
  }

  var step: Step? {
    switch stage {
    case .ready: return .start
    case .asking: return .ask
    case .open(let from): return .send(from: from)
    case .reading, .sending, .done, .failed: return nil
    }
  }

  // MARK: what happens to it

  mutating func wasRead(_ file: Kept) {
    guard stage == .reading else { return }

    name = file.name
    kept = file
    stage = file.bytes == 0 ? .failed(Trouble(.empty)) : .ready
  }

  mutating func fails(_ trouble: Trouble) {
    guard !isOver else { return }

    stage = .failed(trouble)
    waitsUntil = nil
  }

  /// Takes the number of the task that iOS is about to be given. It is written down before the task is
  /// made, so a task is never unknown, and one that was not made is asked about.
  mutating func isSent(from: Int64, tokenEnds: Date) -> Int {
    attempt += 1
    stage = .sending(from: from, tokenEnds: tokenEnds)

    return attempt
  }

  /// iOS has no task for it any more, and nobody heard how the last one ended.
  mutating func lostTask() {
    if case .sending = stage { stage = .asking }
  }

  /// Hears the answer to a start or a question.
  mutating func hears(_ answer: Answer, at now: Date) {
    guard !isOver else { return }

    take(answer, sentBytes: false, at: now)
  }

  /// It goes on by another address or another session, so no task it was given counts any more.
  mutating func leaves() {
    lostTask()
    attempt += 1
  }

  /// Hears how task number `attempt` ended, when that counts. An older one's end doesn't. The last one's
  /// may come when iOS has it no more, as the first thing after the app was ended. By then only that it
  /// brought the photo is news.
  /// - Returns: Whether it counts.
  mutating func hearsTask(_ attempt: Int, _ answer: Answer, at now: Date) -> Bool {
    var isArrived = false
    if case .done = answer { isArrived = true }
    guard attempt == self.attempt, !isOver, isWithSystem || isArrived else { return false }

    // A task that waited in iOS's queue until its token ended says nothing of the file.
    if case .unauthorized = answer, case .sending(_, let tokenEnds) = stage, tokenEnds <= now {
      stage = .asking
    } else {
      take(answer, sentBytes: true, at: now)
    }
    return true
  }

  /// Puts one that failed back in line.
  mutating func triesAgain() {
    guard case .failed(let trouble) = stage, trouble.again else { return }

    tries = 0
    aways = 0
    doubts = 0
    restarts = 0
    if uploadId == nil { most = -1 }
    stage = kept == nil ? .reading : uploadId == nil ? .ready : .asking
  }

  private mutating func take(_ answer: Answer, sentBytes: Bool, at now: Date) {
    waitsUntil = nil

    if case .away(let wait) = answer {
      if uploadId != nil { stage = .asking }
      waitsUntil = now + max(Item.wait(after: aways), wait ?? 0)
      aways += 1
      // Whoever answered before, it was no proxy of a server that is there.
      doubts = 0
      return
    }

    if case .strange(let trouble) = answer { return doubts(trouble, sentBytes: sentBytes, at: now) }

    aways = 0

    switch answer {
    case .done(let outcome):
      stage = .done(outcome)
    case .at(let offset, let id):
      uploadId = id ?? uploadId
      goesOn(from: offset, sentBytes: sentBytes, at: now)
    case .lost:
      startsAgain()
    case .busy(let wait):
      // The server is well and at it, as when it hashes a long file.
      stage = .asking
      waitsUntil = now + max(1, wait ?? 0)
    case .hiccup(let trouble, let wait):
      waitOrFail(trouble, wait, at: now)
    case .unauthorized:
      waitOrFail(Trouble(.signIn), nil, at: now)
    case .refused(let trouble):
      stage = .failed(trouble)
    case .away, .strange:
      break
    }
  }

  private mutating func goesOn(from offset: Int64, sentBytes: Bool, at now: Date) {
    let isWhole = offset >= kept?.bytes ?? 0

    if offset < most { return startsAgain(from: offset) }

    if offset > most {
      most = offset
      tries = 0
      doubts = 0
    } else if sentBytes || isWhole {
      // The server was sent bytes and took none, or has them all and does not finish.
      waitOrFail(Trouble(.server), nil, at: now)
      guard !isOver else { return }
    } else if doubts > 0, let doubted {
      // Lar is there, and what iOS sends still does not get to it.
      guard doubts < Item.doubtsMax(doubted) else { return fails(doubted) }
      waitsUntil = now + Item.wait(after: doubts - 1)
    }

    stage = isWhole ? .asking : .open(from: offset)
  }

  /// Hears something else than Lar. What a task brought back may have been said on another network,
  /// long ago, so the server is asked next. What was just asked comes here only when Lar is there.
  private mutating func doubts(_ trouble: Trouble, sentBytes: Bool, at now: Date) {
    doubts += 1
    doubted = trouble
    guard sentBytes || doubts < Item.doubtsMax(trouble) else { return fails(trouble) }

    if uploadId != nil { stage = .asking }
    if !sentBytes {
      aways = 0
      waitsUntil = now + Item.wait(after: doubts - 1)
    }
  }

  /// The server lost what it had, or what it has is not the file.
  private mutating func startsAgain(from offset: Int64? = nil) {
    guard restarts < Item.restartsMax else {
      stage = .failed(Trouble(.broken))
      return
    }

    restarts += 1
    most = offset ?? -1
    if let offset {
      stage = .open(from: offset)
    } else {
      uploadId = nil
      stage = .ready
    }
  }

  private mutating func waitOrFail(_ trouble: Trouble, _ wait: TimeInterval?, at now: Date) {
    guard tries < Item.triesMax else {
      stage = .failed(trouble)
      return
    }

    if uploadId != nil { stage = .asking }
    waitsUntil = now + max(Item.wait(after: tries), wait ?? 0)
    tries += 1
  }

  static let restartsMax = 1
  static let triesMax = 6

  /// A proxy that refuses does so each time, and one that only fails may get over it.
  static func doubtsMax(_ trouble: Trouble) -> Int { trouble.reason == .server ? triesMax : 2 }

  /// Twice as long after each try, from a second to a minute.
  static func wait(after tries: Int) -> TimeInterval { min(60, pow(2, Double(min(tries, 6)))) }
}
