import Foundation

/// A server, a player, and JavaScript around one plan, which do whatever a seed says.
private struct World {
  private struct Running {
    let call: Call
    let ask: Int
    var sent: Int64 = 0
    var isAnswered = false
  }

  private struct Ask {
    let end: Int64
    var next: Int64
  }

  private var random: Seeded
  private var plan = FilmPlan(address: address(0), turn: 0)
  private let length: Int64
  /// The pass the server takes.
  private var pass = 0
  private var turn = 0
  private var running: [Running] = []
  private var asks: [Int: Ask] = [:]
  private var made = 0
  /// The byte after the last one iOS was given.
  private var reached: Int64 = 0
  /// Whether JavaScript heard that this turn is lost, and has not gone on yet.
  private var isLost = false
  private var isUnsure = false
  /// The address JavaScript gave last.
  private var here = address(0)
  private(set) var faults: [String] = []

  init(seed: UInt64) {
    random = Seeded(seed)
    length = Int64.random(in: 1...(4 * piece), using: &random)
  }

  private mutating func chance(_ of: Int) -> Bool { Int.random(in: 0..<of, using: &random) == 0 }

  private mutating func hold(_ isSo: Bool, _ what: String) {
    if !isSo { faults.append(what) }
  }

  private mutating func take(_ steps: [Step], at place: Int64 = 0) {
    for step in steps {
      switch step {
      case .start(let call):
        hold(!isLost, "asks at an address that gave none")
        hold(call.address == here, "asks where the film is now")

        // A call says not whose it is, so it is told by where that one is.
        guard let of = asks.first(where: { id, one in
          one.next == call.first && !running.contains { $0.ask == id }
        })?.key else { return hold(false, "a call nobody asked for") }

        running.append(Running(call: call, ask: of))
      case .end(let id): running.removeAll { $0.call.id == id }
      case .tell(_, let about): hold(about.length == length, "says how long it is")
      case .give(let id, let count):
        hold(asks[id]?.next == place, "gives the bytes that are next")
        asks[id]?.next += Int64(count)
        reached = place + Int64(count)
        hold(asks[id].map { $0.next <= $0.end } ?? false, "gives no more than is wanted")
      case .finish(let id):
        hold(asks[id].map { $0.next == $0.end } ?? false, "finishes with all of it")
        asks[id] = nil
      case .changed: hold(false, "says nothing of a change to a film that stays the same")
      case .lost(let of):
        hold(of == turn && !isLost, "is lost once in a turn")
        isLost = true
        isUnsure = true
      case .back(let of):
        hold(of == turn && !isLost && isUnsure, "is back once after a loss")
        isUnsure = false
      }
    }
  }

  private mutating func ask() {
    // iOS often goes on where it stopped.
    let isOn = reached < length && chance(2) && !asks.values.contains { $0.next == reached }
    let from = isOn ? reached : Int64.random(in: 0..<length, using: &random)
    let count = Int64.random(in: 1...(length - from), using: &random)
    let isRest = chance(3)

    made += 1
    asks[made] = Ask(end: isRest ? length : from + count, next: from)
    take(plan.asked(made, for: isRest ? .rest(from: from) : .bytes(from: from, count: count)))
  }

  private mutating func goOn() {
    turn += 1
    isLost = false
    here = address(pass)
    take(plan.goOn(at: here, turn: turn))
  }

  /// The server goes on with one call. Nothing breaks when it is `isWell`.
  private mutating func serve(isWell: Bool) {
    guard let at = running.indices.randomElement(using: &random) else { return }

    let one = running[at]
    let call = one.call.id

    if !one.isAnswered {
      guard isWell || !chance(6) else { return lose(call) }

      running[at].isAnswered = true

      let isRefused = one.call.address != address(pass)

      take(plan.answered(call, isRefused ? Answer(status: 401) : good(one.call, of: length)))

      return
    }

    let left = min(one.call.last + 1, length) - one.call.first - one.sent

    if left == 0 || (!isWell && one.sent > 0 && chance(6)) {
      running.remove(at: at)

      let steps = plan.ended(call, isBroken: chance(2))

      hold(left > 0 || !steps.contains(.lost(turn: turn)), "loses nothing once all of it came")
      take(steps)
    } else if !isWell, chance(8) {
      lose(call)
    } else {
      let count = chance(3) ? left : Int64.random(in: 1...left, using: &random)
      let place = one.call.first + one.sent

      running[at].sent += count
      take(plan.came(Int(count), for: call), at: place)
    }
  }

  private mutating func lose(_ call: Int) {
    running.removeAll { $0.call.id == call }
    take(plan.ended(call, isBroken: true))
  }

  /// Something happens, be it to the player, the server, or the pass.
  mutating func happen() {
    switch Int.random(in: 0..<12, using: &random) {
    case 0, 1: if asks.count < 5 { ask() }
    case 2:
      guard let id = asks.keys.sorted().randomElement(using: &random), chance(2) else { return }

      asks[id] = nil
      take(plan.cancelled(id))
    case 3: if chance(3) { pass += 1 }
    case 4: if isLost || chance(6) { goOn() }
    default: serve(isWell: false)
    }
  }

  /// All is well from now on, so everything iOS waits for has to come.
  mutating func settle() {
    for _ in 0..<20_000 where !asks.isEmpty {
      if isLost { goOn() } else if running.isEmpty { break } else { serve(isWell: true) }
    }

    hold(asks.isEmpty, "gives all that is waited for")
  }
}

func historyTests() {
  test("gives all that is wanted, in order, whatever breaks on the way") {
    for seed in 1...UInt64(4000) {
      var world = World(seed: seed)

      for _ in 0..<80 { world.happen() }

      world.settle()

      if let fault = world.faults.first {
        expect(false, "seed \(seed): \(fault)")

        return
      }
    }
  }
}
