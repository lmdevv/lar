import Foundation

/// What iOS asks of a film.
enum Wanted: Equatable {
  /// Only what the film is, and how long.
  case about
  /// This many bytes from an offset on.
  case bytes(from: Int64, count: Int64)
  /// All there is from an offset on.
  case rest(from: Int64)
}

/// What the server says of a piece before its bytes come.
struct Answer: Equatable {
  var status: Int
  /// `Content-Range`.
  var range: String?
  /// `Content-Type`.
  var type: String?
  /// `ETag`, which changes with the file.
  var tag: String?
}

/// What iOS is told of a film.
struct About: Equatable {
  var type: String?
  var length: Int64
}

/// One piece as the server is asked for it.
struct Call: Equatable {
  let id: Int
  let address: URL
  /// The first byte, and the last one.
  let first: Int64
  let last: Int64

  var range: String { "bytes=\(first)-\(last)" }
}

/// Something to do, in the order given. `ask` is the number of what iOS asked for.
enum Step: Equatable {
  case start(Call)
  /// Ends a call nobody waits for any more.
  case end(call: Int)
  case tell(ask: Int, About)
  /// Passes on the first `count` of the bytes that just came.
  case give(ask: Int, count: Int)
  case finish(ask: Int)
  /// The address of this turn gave none, and everything waits for the next one.
  case lost(turn: Int)
  /// The address of this turn answers, which the one before it did not.
  case back(turn: Int)
  /// The film became another file, so it has to be loaded anew. What iOS asked for waits until then
  /// and never fails, as the player's error could be heard before this, and would be taken for a film
  /// that can't be played.
  case changed(turn: Int)
}

/// Decides how one film is loaded: which piece is asked for, what an answer means, and what waits.
/// It does nothing itself, so all of it runs in a test.
///
/// The film has one address after another, as passes end and connections do. Each is a turn, and a
/// call belongs to the turn it was made in. What becomes of an older one's call says nothing of the
/// address there is now.
///
/// iOS is not told of a piece that fails. It would ask for the same address again and again, and say
/// nothing when there is no more to play. What it asked for waits instead, while it plays what it
/// has, until the next turn.
struct FilmPlan {
  /// The most one call asks for. The server sends no more of a film in one answer, so it can check
  /// again who watches, and iOS takes an answer shorter than what it asked for as a broken one.
  static let pieceBytes: Int64 = 8 * 1024 * 1024

  /// The least one call asks for as the film runs. Every two seconds iOS says that it wants all the
  /// rest of it, takes two seconds of that, and has enough, so most of a whole piece would come for
  /// nothing.
  static let sipBytes: Int64 = 512 * 1024

  /// How much iOS took from one place on until the film runs. Before that it waits for each byte, so
  /// it gets them in whole pieces.
  static let runsAfter: Int64 = 4 * 1024 * 1024

  /// How much is asked for to learn what the film is.
  private static let glance: Int64 = 2

  private struct Ask {
    let wanted: Wanted
    /// The first byte iOS wants.
    let from: Int64
    /// Whether the film runs, and this is for later.
    var isForLater = false
    /// The next byte to ask for.
    var next: Int64
    /// The byte after the last one iOS wants; nil for all there is until the server says how much.
    var end: Int64?
  }

  private struct Running {
    let ask: Int
    let turn: Int
    let call: Call
    var isAnswered = false
  }

  private struct File: Equatable {
    let length: Int64
    let tag: String?
  }

  private var address: URL
  /// How many addresses there were before this one, as JavaScript counts them.
  private(set) var turn: Int
  private var asks: [Int: Ask] = [:]
  private var running: [Int: Running] = [:]
  /// The asks that wait for the next turn, the oldest first.
  private var waiting: [Int] = []
  /// Whether this turn's address failed.
  private var isLost = false
  /// Whether no address has answered since one failed.
  private var isUnsure = false
  /// What the film was when it began to come. Pieces of another file never go after it.
  private var file: File?
  /// What came of the film without a gap since it began or went elsewhere.
  private var had: Range<Int64> = 0..<0
  /// Whether it is over: the player is gone, or the film became another file.
  private var isOver = false
  private var calls = 0

  init(address: URL, turn: Int) {
    self.address = address
    self.turn = turn
  }

  // MARK: - What iOS says

  mutating func asked(_ id: Int, for wanted: Wanted) -> [Step] {
    guard !isOver else { return [] }

    switch wanted {
    case .about: asks[id] = Ask(wanted: wanted, from: 0, next: 0, end: Self.glance)
    case .bytes(let from, let count):
      asks[id] = Ask(wanted: wanted, from: from, next: from, end: from + count)
    case .rest(let from):
      // Going on it asks again for what came and was not taken, which is a piece at most. From
      // further back the person went there, and waits.
      let isOn = had.upperBound - Self.pieceBytes...had.upperBound ~= from

      if !isOn { had = from..<from }

      asks[id] = Ask(
        wanted: wanted, from: from, isForLater: from - had.lowerBound >= Self.runsAfter,
        next: from, end: file?.length)
    }

    return goOn(with: id)
  }

  /// iOS wants it no more.
  mutating func cancelled(_ id: Int) -> [Step] {
    asks[id] = nil
    waiting.removeAll { $0 == id }

    return end { $0.ask == id }
  }

  /// The player is gone, and with it all that it asked for.
  mutating func stop() -> [Step] {
    isOver = true
    asks = [:]
    waiting = []

    return end { _ in true }
  }

  // MARK: - What JavaScript says

  /// The next turn: what waits is asked of `address`, and all that comes after.
  mutating func goOn(at address: URL, turn: Int) -> [Step] {
    // A turn is heard of once.
    guard turn > self.turn else { return [] }

    let all = waiting

    self.address = address
    self.turn = turn
    isLost = false
    waiting = []

    return all.flatMap { goOn(with: $0) }
  }

  // MARK: - What the server says

  mutating func answered(_ call: Int, _ answer: Answer) -> [Step] {
    guard let one = running[call], let ask = asks[one.ask] else { return [] }

    guard let length = length(of: answer, from: one.call.first) else {
      return end { $0.call.id == call } + failed(one)
    }

    let came = File(length: length, tag: answer.tag)

    if let file, file != came { return becameAnother() }

    file = came
    running[call]?.isAnswered = true
    asks[one.ask]?.end = min(ask.end ?? length, length)

    var steps: [Step] = []

    if one.turn == turn, !isLost, isUnsure {
      isUnsure = false
      steps.append(.back(turn: turn))
    }

    steps.append(.tell(ask: one.ask, About(type: answer.type, length: length)))

    guard ask.wanted == .about else { return steps }

    return steps + end { $0.call.id == call } + finish(one.ask)
  }

  mutating func came(_ count: Int, for call: Int) -> [Step] {
    guard let one = running[call], one.isAnswered, let ask = asks[one.ask] else { return [] }

    // A server may send more than it was asked for.
    let room = min(one.call.last + 1, ask.end ?? .max) - ask.next
    let good = min(Int64(count), room)

    guard good > 0 else { return [] }

    asks[one.ask]?.next += good

    if ask.next <= had.upperBound {
      had = had.lowerBound..<max(had.upperBound, ask.next + good)
    }

    return [.give(ask: one.ask, count: Int(good))]
  }

  mutating func ended(_ call: Int, isBroken: Bool) -> [Step] {
    guard let one = running.removeValue(forKey: call), let ask = asks[one.ask] else { return [] }

    // A connection that breaks after the last byte of the piece took nothing away.
    if ask.next > one.call.last || isDone(ask) { return goOn(with: one.ask) }

    let isEmpty = ask.next == one.call.first

    return isBroken || isEmpty ? failed(one) : goOn(with: one.ask)
  }

  // MARK: - The parts of it

  private func isDone(_ ask: Ask) -> Bool {
    ask.next >= min(ask.end ?? .max, file?.length ?? .max)
  }

  /// How much to ask for next. What is for later comes in small pieces first. They grow while iOS goes
  /// on listening, as it does on a slow line, where the way to the server and back takes its time too.
  private func size(of ask: Ask) -> Int64 {
    ask.isForLater
      ? min(Self.pieceBytes, max(Self.sipBytes, (ask.next - ask.from) / 4)) : Self.pieceBytes
  }

  /// Asks for the next piece, unless there is none or the address fails.
  private mutating func goOn(with id: Int) -> [Step] {
    guard let ask = asks[id] else { return [] }

    if isDone(ask) { return finish(id) }

    if isLost {
      waiting.append(id)

      return []
    }

    calls += 1

    let call = Call(
      id: calls,
      address: address,
      first: ask.next,
      last: min(ask.end ?? .max, ask.next + size(of: ask)) - 1
    )

    running[call.id] = Running(ask: id, turn: turn, call: call)

    return [.start(call)]
  }

  private mutating func finish(_ id: Int) -> [Step] {
    asks[id] = nil

    return [.finish(ask: id)]
  }

  /// After a call gave none. An older turn's is asked for again where the film is now.
  private mutating func failed(_ one: Running) -> [Step] {
    guard one.turn == turn, !isLost else { return goOn(with: one.ask) }

    isLost = true
    isUnsure = true

    return goOn(with: one.ask) + [.lost(turn: turn)]
  }

  /// The bytes iOS has are of a file that is no more.
  private mutating func becameAnother() -> [Step] {
    stop() + [.changed(turn: turn)]
  }

  private mutating func end(where isOne: (Running) -> Bool) -> [Step] {
    let all = running.values.filter(isOne).map(\.call.id).sorted()

    for id in all { running[id] = nil }

    return all.map { .end(call: $0) }
  }

  /// How long the whole film is; nil for an answer that is not the piece that was asked for.
  private func length(of answer: Answer, from first: Int64) -> Int64? {
    let start = "bytes \(first)-"

    guard answer.status == 206, let range = answer.range, range.hasPrefix(start) else { return nil }

    let parts = range.dropFirst(start.count).split(separator: "/", omittingEmptySubsequences: false)

    guard
      parts.count == 2,
      let last = Int64(parts[0]),
      let total = Int64(parts[1]),
      last >= first,
      total > last
    else { return nil }

    return total
  }
}
