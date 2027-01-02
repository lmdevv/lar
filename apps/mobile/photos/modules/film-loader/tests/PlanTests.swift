import Foundation

let piece = FilmPlan.pieceBytes

private let sip = FilmPlan.sipBytes

func address(_ pass: Int) -> URL { URL(string: "https://lar.test/film?ticket=\(pass)")! }

private func plan() -> FilmPlan { FilmPlan(address: address(0), turn: 0) }

/// The calls among `steps`.
func started(_ steps: [Step]) -> [Call] {
  steps.compactMap { if case .start(let call) = $0 { call } else { nil } }
}

/// The server's answer to a call, of a film of `length` bytes.
func good(_ call: Call, of length: Int64, tag: String = "one") -> Answer {
  Answer(
    status: 206,
    range: "bytes \(call.first)-\(min(call.last, length - 1))/\(length)",
    type: "video/mp4",
    tag: tag
  )
}

private let refused = Answer(status: 401)

func planTests() {
  test("asks for a long stretch piece by piece, and for no byte past it") {
    var plan = plan()
    let length = 2 * piece + 10
    let first = started(plan.asked(1, for: .rest(from: 0)))[0]

    equal(first.range, "bytes=0-\(piece - 1)")
    equal(plan.answered(first.id, good(first, of: length)), [.tell(ask: 1, About(type: "video/mp4", length: length))])
    equal(plan.came(Int(piece), for: first.id), [.give(ask: 1, count: Int(piece))])

    let second = started(plan.ended(first.id, isBroken: false))[0]

    equal(second.range, "bytes=\(piece)-\(2 * piece - 1)")
    _ = plan.answered(second.id, good(second, of: length))
    _ = plan.came(Int(piece), for: second.id)

    let third = started(plan.ended(second.id, isBroken: false))[0]

    equal(third.range, "bytes=\(2 * piece)-\(length - 1)")
    _ = plan.answered(third.id, good(third, of: length))
    _ = plan.came(10, for: third.id)
    equal(plan.ended(third.id, isBroken: false), [.finish(ask: 1)])
  }

  /// A plan whose film, a hundred pieces long, came from `from` on until iOS had `count` bytes of it
  /// and wanted no more for now.
  func running(from: Int64 = 0, count: Int64) -> FilmPlan {
    var plan = plan()
    var left = count
    var call = started(plan.asked(1, for: .rest(from: from)))[0]

    while left > 0 {
      let some = min(left, call.last - call.first + 1)

      _ = plan.answered(call.id, good(call, of: 100 * piece))
      _ = plan.came(Int(some), for: call.id)
      left -= some

      if left > 0 { call = started(plan.ended(call.id, isBroken: false))[0] }
    }

    _ = plan.cancelled(1)

    return plan
  }

  /// How much each of the first calls for what iOS asks asks for, when all of it comes.
  func sizes(_ plan: FilmPlan, from: Int64, calls: Int) -> [Int64] {
    var plan = plan
    var all: [Int64] = []
    var call = started(plan.asked(2, for: .rest(from: from)))[0]

    for _ in 0..<calls {
      let size = call.last - call.first + 1

      all.append(size)
      _ = plan.answered(call.id, good(call, of: 100 * piece))
      _ = plan.came(Int(size), for: call.id)
      call = started(plan.ended(call.id, isBroken: false))[0]
    }

    return all
  }

  test("asks for whole pieces until the film runs, and for little at a time from then on") {
    let runs = FilmPlan.runsAfter

    equal(sizes(running(count: runs - 1), from: runs - 1, calls: 2), [piece, piece], "it begins")
    equal(sizes(running(count: runs), from: runs, calls: 4), [sip, sip, sip, sip], "it runs")
    equal(sizes(running(count: 3 * piece), from: 2 * piece, calls: 1), [sip], "a piece of it again")
    equal(sizes(running(count: piece), from: 0, calls: 1), [piece], "all of it again")
  }

  test("asks for more at a time while iOS goes on listening, up to a whole piece") {
    let all = sizes(running(count: piece), from: piece, calls: 30)

    expect(zip(all, all.dropFirst()).allSatisfy { $0 <= $1 }, "never less than before")
    equal(all[5], 5 * sip / 4, "a quarter of what it took")
    equal(all.last, piece)
  }

  test("asks for whole pieces again where the film goes on elsewhere") {
    let plan = running(count: 2 * piece)

    equal(sizes(plan, from: 50 * piece, calls: 1), [piece], "later")
    equal(sizes(plan, from: 2 * piece + 1, calls: 1), [piece], "past a gap")
    equal(sizes(running(count: 3 * piece), from: 2 * piece - 1, calls: 1), [piece], "further back")
    equal(sizes(running(from: 50 * piece, count: piece), from: 51 * piece, calls: 1), [sip], "it runs there")
    equal(sizes(running(from: 50 * piece, count: piece), from: 0, calls: 1), [piece], "and back")
  }

  test("still runs where it was after iOS read a bit elsewhere") {
    var plan = running(count: piece)
    let bit = started(plan.asked(3, for: .bytes(from: 50 * piece, count: 100)))[0]

    _ = plan.answered(bit.id, good(bit, of: 100 * piece))
    _ = plan.came(100, for: bit.id)
    _ = plan.ended(bit.id, isBroken: false)
    equal(sizes(plan, from: piece, calls: 1), [sip])
  }

  test("asks for the rest of a piece that came in part") {
    var plan = plan()
    let call = started(plan.asked(1, for: .bytes(from: 5, count: 100)))[0]

    equal(call.range, "bytes=5-104")
    _ = plan.answered(call.id, good(call, of: 1000))
    _ = plan.came(40, for: call.id)
    equal(started(plan.ended(call.id, isBroken: false)).map(\.range), ["bytes=45-104"])
  }

  test("gives iOS no more than it asked for, whatever the server sends") {
    var plan = plan()
    let call = started(plan.asked(1, for: .bytes(from: 5, count: 100)))[0]

    _ = plan.answered(call.id, good(call, of: 1000))
    equal(plan.came(90, for: call.id), [.give(ask: 1, count: 90)])
    equal(plan.came(90, for: call.id), [.give(ask: 1, count: 10)])
    equal(plan.came(90, for: call.id), [])
    equal(plan.ended(call.id, isBroken: false), [.finish(ask: 1)])
  }

  test("learns what the film is from two bytes, and not from a whole piece") {
    var plan = plan()
    let call = started(plan.asked(1, for: .about))[0]

    equal(call.range, "bytes=0-1")
    equal(
      plan.answered(call.id, good(call, of: 1000)),
      [.tell(ask: 1, About(type: "video/mp4", length: 1000)), .end(call: call.id), .finish(ask: 1)]
    )
  }

  test("asks the server for nothing when there is nothing to ask for") {
    var plan = plan()

    equal(plan.asked(1, for: .bytes(from: 7, count: 0)), [.finish(ask: 1)])

    let call = started(plan.asked(2, for: .about))[0]

    _ = plan.answered(call.id, good(call, of: 1000))
    equal(plan.asked(3, for: .bytes(from: 1000, count: 5)), [.finish(ask: 3)], "past the end")
    equal(plan.asked(4, for: .rest(from: 1000)), [.finish(ask: 4)], "the rest past the end")
  }

  test("waits after a refusal, says so once, and goes on at the next address") {
    let bads = [
      refused, Answer(status: 503), Answer(status: 200), Answer(status: 206, range: "bytes 9-10/11"),
      Answer(status: 200, range: "bytes 0-99/1000"), Answer(status: 206, range: "bytes 0-99/-5"),
      Answer(status: 206, range: "bytes 0-99/0"), Answer(status: 206, range: "bytes 0-99/99"),
      Answer(status: 206, range: "bytes 0-99/*"), Answer(status: 206, range: "bytes 0-99"),
      Answer(status: 206, range: "bytes 0--1/1000"),
    ]

    for bad in bads {
      var plan = plan()
      let one = started(plan.asked(1, for: .bytes(from: 0, count: 100)))[0]
      let two = started(plan.asked(2, for: .bytes(from: 200, count: 100)))[0]

      equal(plan.answered(one.id, bad), [.end(call: one.id), .lost(turn: 0)])
      equal(plan.answered(two.id, bad), [.end(call: two.id)])
      equal(plan.asked(3, for: .bytes(from: 400, count: 100)), [], "a new one waits")

      let next = started(plan.goOn(at: address(1), turn: 1))

      equal(next.map(\.range), ["bytes=0-99", "bytes=200-299", "bytes=400-499"])
      equal(Set(next.map(\.address)), [address(1)])
      equal(plan.answered(next[0].id, good(next[0], of: 1000)).first, .back(turn: 1))
      equal(plan.answered(next[1].id, good(next[1], of: 1000)).count, 1, "says it once")
    }
  }

  test("goes on after the last byte that came before the connection broke") {
    var plan = plan()
    let call = started(plan.asked(1, for: .bytes(from: 0, count: 100)))[0]

    _ = plan.answered(call.id, good(call, of: 1000))
    _ = plan.came(30, for: call.id)
    equal(plan.ended(call.id, isBroken: true), [.lost(turn: 0)])
    equal(started(plan.goOn(at: address(0), turn: 1)).map(\.range), ["bytes=30-99"])
  }

  test("loses nothing when the connection breaks after the last byte of a piece") {
    var plan = plan()
    let first = started(plan.asked(1, for: .rest(from: 0)))[0]

    _ = plan.answered(first.id, good(first, of: piece + 10))
    _ = plan.came(Int(piece), for: first.id)

    let next = plan.ended(first.id, isBroken: true)

    equal(next.count, 1, "nothing is lost")
    equal(started(next).map(\.range), ["bytes=\(piece)-\(piece + 9)"])

    let second = started(next)[0]

    _ = plan.answered(second.id, good(second, of: piece + 10))
    _ = plan.came(10, for: second.id)
    equal(plan.ended(second.id, isBroken: true), [.finish(ask: 1)])
  }

  test("gives iOS no byte before the server has said what it is of") {
    var plan = plan()
    let call = started(plan.asked(1, for: .bytes(from: 0, count: 100)))[0]

    equal(plan.came(40, for: call.id), [])
    _ = plan.answered(call.id, good(call, of: 1000))
    equal(plan.came(100, for: call.id), [.give(ask: 1, count: 100)], "all of it is still wanted")
  }

  test("does not ask without end for a piece that never has a byte") {
    var plan = plan()
    let call = started(plan.asked(1, for: .bytes(from: 0, count: 100)))[0]

    _ = plan.answered(call.id, good(call, of: 1000))
    equal(plan.ended(call.id, isBroken: false), [.lost(turn: 0)])
  }

  test("an older address's refusal says nothing of the newer one") {
    var plan = plan()
    let one = started(plan.asked(1, for: .bytes(from: 0, count: 100)))[0]
    let two = started(plan.asked(2, for: .bytes(from: 200, count: 100)))[0]

    _ = plan.answered(one.id, refused)

    let again = started(plan.goOn(at: address(1), turn: 1))[0]
    let late = plan.answered(two.id, refused)

    equal(late.count, 2, "nothing is lost")
    equal(started(late).map(\.address), [address(1)], "it is asked for anew")
    equal(plan.answered(again.id, good(again, of: 1000)).first, .back(turn: 1))
    equal(started(plan.asked(3, for: .bytes(from: 400, count: 100))).count, 1, "nothing waits")
  }

  test("an older address's answer says nothing of the newer one either, and its bytes are good") {
    var plan = plan()
    let one = started(plan.asked(1, for: .bytes(from: 0, count: 100)))[0]
    let two = started(plan.asked(2, for: .bytes(from: 200, count: 100)))[0]

    _ = plan.answered(one.id, refused)
    _ = plan.goOn(at: address(1), turn: 1)
    equal(plan.answered(two.id, good(two, of: 1000)).count, 1, "it does not say that it is back")
    equal(plan.came(100, for: two.id), [.give(ask: 2, count: 100)])
    equal(plan.ended(two.id, isBroken: false), [.finish(ask: 2)])
  }

  test("an answer in a turn that is lost already does not say that it is back") {
    var plan = plan()
    let one = started(plan.asked(1, for: .bytes(from: 0, count: 100)))[0]
    let two = started(plan.asked(2, for: .bytes(from: 200, count: 100)))[0]

    _ = plan.answered(one.id, refused)
    equal(plan.answered(two.id, good(two, of: 1000)).count, 1)
  }

  test("hears of a turn once, and of none before it") {
    var plan = plan()
    let call = started(plan.asked(1, for: .bytes(from: 0, count: 100)))[0]

    _ = plan.goOn(at: address(2), turn: 2)
    _ = plan.goOn(at: address(1), turn: 1)
    equal(started(plan.answered(call.id, refused)).map(\.address), [address(2)])
  }

  test("never puts the bytes of another file after those of the first") {
    for another in [("one", Int64(999)), ("two", Int64(1000))] {
      var plan = plan()
      let one = started(plan.asked(1, for: .bytes(from: 0, count: 100)))[0]
      let two = started(plan.asked(2, for: .bytes(from: 200, count: 100)))[0]

      _ = plan.answered(one.id, good(one, of: 1000))
      _ = plan.goOn(at: address(3), turn: 3)
      equal(
        plan.answered(two.id, good(two, of: another.1, tag: another.0)),
        [.end(call: one.id), .end(call: two.id), .changed(turn: 3)],
        "says so, and fails nothing, which could be heard first"
      )
      equal(plan.came(100, for: one.id), [])
      equal(plan.asked(3, for: .about), [], "it loads no more")
    }
  }

  test("ends what iOS wants no more, on its way or waiting") {
    var plan = plan()
    let call = started(plan.asked(1, for: .bytes(from: 0, count: 100)))[0]

    equal(plan.cancelled(1), [.end(call: call.id)])

    let two = started(plan.asked(2, for: .bytes(from: 0, count: 100)))[0]

    _ = plan.answered(two.id, refused)
    equal(plan.cancelled(2), [])
    equal(plan.goOn(at: address(1), turn: 1), [])
  }

  test("is quiet once it is stopped") {
    var plan = plan()
    let one = started(plan.asked(1, for: .bytes(from: 0, count: 100)))[0]
    let two = started(plan.asked(2, for: .bytes(from: 200, count: 100)))[0]

    _ = plan.answered(one.id, refused)
    equal(plan.stop(), [.end(call: two.id)])
    equal(plan.ended(two.id, isBroken: true), [], "the call that was ended")
    equal(plan.goOn(at: address(1), turn: 1), [], "what waited")
    equal(plan.asked(3, for: .about), [])
  }
}
