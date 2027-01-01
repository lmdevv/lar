import Foundation

private func reply(_ status: Int, _ body: String = "") -> Reply { Reply(status: status, body: Data(body.utf8)) }

private func refusal(_ code: String) -> String { #"{"code":"\#(code)","message":"Said so"}"# }

func ruleTests() async {
  await test("each answer of the server means one thing") {
    let said = "Said so"
    let table: [(Asked, Reply, Answer)] = [
      (.start, reply(200, #"{"kind":"have","photoId":"p","restored":false}"#), .done(.had)),
      (.start, reply(200, #"{"kind":"have","photoId":"p","restored":true}"#), .done(.restored)),
      (.start, reply(200, #"{"kind":"send","uploadId":"u","offset":5,"chunkBytes":8}"#), .at(5, uploadId: "u")),
      (.bytes, reply(200, #"{"kind":"more","offset":7}"#), .at(7, uploadId: nil)),
      (.bytes, reply(200, #"{"kind":"done","photoId":"p","had":false,"restored":false}"#), .done(.uploaded)),
      (.bytes, reply(200, "<html>"), .strange(Trouble(.server))),
      (.start, reply(400, refusal("invalid_args")), .refused(Trouble(.kind))),
      (.bytes, reply(401, refusal("unauthenticated")), .unauthorized),
      (.start, reply(401, "proxy"), .strange(Trouble(.address))),
      (.start, reply(403, refusal("forbidden")), .refused(Trouble(.forbidden))),
      (.start, reply(404, "<html>"), .strange(Trouble(.address))),
      (.bytes, reply(404, refusal("rest_no_route")), .strange(Trouble(.address))),
      (.bytes, reply(409, #"{"offset":3}"#), .strange(Trouble(.address))),
      (.bytes, reply(404, refusal("not_found")), .lost),
      (.bytes, reply(409, #"{"code":"conflict","message":"x","offset":3}"#), .at(3, uploadId: nil)),
      (.start, reply(409, refusal("conflict")), .refused(Trouble(.refused, said))),
      (.bytes, reply(413, "nginx"), .strange(Trouble(.large))),
      (.bytes, reply(422, refusal("invalid_args")), .lost),
      (.bytes, reply(423, refusal("conflict")), .busy(wait: nil)),
      (.start, reply(507, refusal("rate_limited")), .refused(Trouble(.room, said))),
      (.bytes, reply(500, "nginx"), .strange(Trouble(.server))),
      (.bytes, reply(500, refusal("internal")), .hiccup(Trouble(.server, said), wait: nil)),
      (.start, reply(507, refusal("internal")), .refused(Trouble(.server, said))),
      (.bytes, reply(0), .away(wait: nil)),
      (.bytes, Reply(status: 503, retryAfter: 9), .away(wait: 9)),
    ]
    for (asked, reply, wanted) in table { equal(Answer(reply, to: asked), wanted, "\(reply.status) to \(asked)") }
  }

  await test("the rules of each trouble are those the apps have words for") {
    struct Rule: Decodable, Equatable {
      let again: Bool
      let meets: String
    }
    let table = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../../../../packages/photos-core/src/upload-troubles.json")
    let rules = try JSONDecoder().decode([String: Rule].self, from: Data(contentsOf: table))
    let here = Reason.allCases.map { ($0.rawValue, Rule(again: $0.again, meets: $0.meets.rawValue)) }
    equal(Dictionary(uniqueKeysWithValues: here), rules)
  }

  await test("a file fails after as many tries as it has, and a server that is away costs none") {
    let now = Date(timeIntervalSince1970: 0)
    var item = Item(owner: Owner(core: "s", userId: "u"), photo: "p", place: 1, name: "a")
    item.wasRead(Kept(path: "p/a", name: "a", bytes: 10, sha256: "x", modifiedAt: 0))
    for _ in 0..<100 { item.hears(.away(wait: nil), at: now) }
    equal(item.stage, .ready)
    equal(item.waitsUntil, now + 60)
    for _ in 0..<Item.triesMax { item.hears(.hiccup(Trouble(.server), wait: nil), at: now) }
    expect(!item.isOver)
    item.hears(.hiccup(Trouble(.server), wait: nil), at: now)
    equal(item.trouble?.reason, .server)
  }

  await test("a server that takes bytes and has no more of them is not asked for ever") {
    let now = Date(timeIntervalSince1970: 0)
    var item = Item(owner: Owner(core: "s", userId: "u"), photo: "p", place: 1, name: "a")
    item.wasRead(Kept(path: "p/a", name: "a", bytes: 10, sha256: "x", modifiedAt: 0))
    item.hears(.at(0, uploadId: "u"), at: now)
    for _ in 0..<20 where !item.isOver {
      guard case .open(let from) = item.stage else { item.hears(.at(0, uploadId: nil), at: now); continue }
      let attempt = item.isSent(from: from, tokenEnds: .distantFuture)
      _ = item.hearsTask(attempt, .at(0, uploadId: nil), at: now)
    }
    equal(item.trouble?.reason, .server)
  }

  await test("of a task that iOS has no more only the photo's arrival is news, and of an older one nothing") {
    var item = Item(owner: Owner(core: "s", userId: "u"), photo: "p", place: 1, name: "a")
    item.wasRead(Kept(path: "p/a", name: "a", bytes: 10, sha256: "x", modifiedAt: 0))
    item.hears(.at(0, uploadId: "u"), at: .distantPast)
    let attempt = item.isSent(from: 0, tokenEnds: .distantFuture)
    item.lostTask()
    let before = item
    for answer in [Answer.lost, .away(wait: nil), .unauthorized, .refused(Trouble(.room)), .at(5, uploadId: nil)] {
      equal(item.hearsTask(attempt, answer, at: .distantPast), false, "\(answer)")
    }
    equal(item, before)

    var later = item
    later.leaves()
    equal(later.hearsTask(attempt, .done(.uploaded), at: .distantPast), false)
    equal(item.hearsTask(attempt, .done(.uploaded), at: .distantPast), true)
    equal(item.stage, .done(.uploaded))
  }

  await test("a server that loses what it had is sent that once more, and no third time") {
    var item = Item(owner: Owner(core: "s", userId: "u"), photo: "p", place: 1, name: "a")
    item.wasRead(Kept(path: "p/a", name: "a", bytes: 10, sha256: "x", modifiedAt: 0))
    item.hears(.at(8, uploadId: "u"), at: .distantPast)
    item.hears(.at(3, uploadId: nil), at: .distantPast)
    equal(item.step, .send(from: 3))
    equal(item.arrived, 3)
    item.hears(.at(8, uploadId: nil), at: .distantPast)
    item.hears(.at(3, uploadId: nil), at: .distantPast)
    equal(item.trouble?.reason, .broken)
  }

  await test("a server that has all of a file and does not finish is asked ever more seldom, and not for ever") {
    let now = Date(timeIntervalSince1970: 0)
    var item = Item(owner: Owner(core: "s", userId: "u"), photo: "p", place: 1, name: "a")
    item.wasRead(Kept(path: "p/a", name: "a", bytes: 10, sha256: "x", modifiedAt: 0))
    item.hears(.at(10, uploadId: "u"), at: now)
    equal(item.step, .ask)
    for nth in 0..<Item.triesMax {
      item.hears(.at(10, uploadId: nil), at: now)
      equal(item.waitsUntil, now + Item.wait(after: nth))
    }
    item.hears(.at(10, uploadId: nil), at: now)
    equal(item.trouble?.reason, .server)
  }

  await test("a live photo says the most that became of its files") {
    let table: [([Outcome], Outcome)] = [
      ([.had, .uploaded], .uploaded), ([.uploaded, .restored], .uploaded), ([.had, .restored], .restored), ([.had, .had], .had),
    ]
    for (parts, whole) in table {
      let items = parts.map { part in
        var item = Item(owner: Owner(core: "s", userId: "u"), photo: "p", place: 1, name: "a")
        item.hears(.done(part), at: .distantPast)
        return item
      }
      let progress = Progress(items, sent: [:], isAway: false)
      equal([progress.total, progress.uploaded, progress.restored, progress.had],
        [1, whole == .uploaded ? 1 : 0, whole == .restored ? 1 : 0, whole == .had ? 1 : 0], "\(parts)")
    }
  }

  await test("a queue that is broken is begun anew, and one that can't be opened now is kept") {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).sqlite")
    defer { try? FileManager.default.removeItem(at: file) }
    try Data("not a database, and long enough to be taken for one".utf8).write(to: file)
    let queue = try Queue(at: file)
    let item = Item(owner: Owner(core: "s", userId: "u"), photo: "p", place: 1, name: "a")
    try queue.write([item])
    equal(try Queue(at: file).load().items, [item])

    // One that can't be opened now stays as it is.
    chmod(file.path, 0)
    expect((try? Queue(at: file)) == nil, "opened")
    chmod(file.path, 0o600)
    equal(try Queue(at: file).load().items, [item])
  }

  await test("all that can still get there are counted, however many are named") {
    let owner = Owner(core: "s", userId: "u")
    let item = { (photo: String, trouble: Reason?) in
      var item = Item(owner: owner, photo: photo, place: 1, name: "a")
      if let trouble { item.fails(Trouble(trouble)) }
      return item
    }
    let lost = (0..<250).map { item("lost \($0)", .empty) }
    equal(Progress(lost, sent: [:], isAway: false).waiting, 0)

    let others = (0..<210).map { item("left \($0)", nil) } + [item("again", .room)]
    // Only its clip can be tried again.
    let live = [item("live", .empty), item("live", .room)]
    equal(Progress(lost + others + live, sent: [:], isAway: false).waiting, 212)

    // Those that can be tried again are counted too, and a Live Photo says what trying again can help.
    for live in [live, live.reversed()] {
      let progress = Progress(lost + others + live, sent: [:], isAway: false)
      equal(progress.again, 2)
      equal(progress.failures.count, 200)
      equal(Progress(live, sent: [:], isAway: false).failures.map(\.reason), [.room])
    }
    equal(Progress(lost, sent: [:], isAway: false).again, 0)
  }

  await test("a Live Photo is never taken for whole without its still and its clip") {
    let files = { (names: [String]) in names.map { URL(fileURLWithPath: "/live/\($0)") } }
    let parts = { (names: [String]) in try LivePhoto.parts(of: files(names), named: nil).map(\.name) }

    equal(try parts(["metadata.plist", "IMG_1.MOV", "IMG_1.HEIC"]), ["IMG_1.HEIC", "IMG_1.MOV"])
    equal(try parts(["b.mov", "b.jpg", "a.heic"]).sorted(), ["a.heic", "b.jpg", "b.mov"])
    for names in [[], ["IMG_1.HEIC"], ["IMG_1.MOV"], ["IMG_1.HEIC", "metadata.plist"], ["a.heic", "b.jpg"]] {
      expect((try? parts(names)) == nil, "\(names) passes for whole")
    }
  }

  await test("a Live Photo goes under the name that the person knows, each file with its own ending") {
    // What the phone calls it, the files it gives, and what they are sent as.
    let table: [(String?, [String], [String])] = [
      ("LIVE_0002", ["IMG_0308.JPG", "IMG_0308.MOV"], ["LIVE_0002.JPG", "LIVE_0002.MOV"]),
      ("LIVE_0002", ["FullSizeRender.mov", "FullSizeRender.heic"], ["LIVE_0002.heic", "LIVE_0002.mov"]),
      ("LIVE_0002.HEIC", ["IMG_1.JPG", "IMG_1.MOV"], ["LIVE_0002.JPG", "LIVE_0002.MOV"]),
      ("Trip 1.5", ["IMG_1.HEIC", "IMG_1.MOV"], ["Trip 1.5.HEIC", "Trip 1.5.MOV"]),
      ("a/b", ["IMG_1.HEIC", "IMG_1.MOV"], ["a-b.HEIC", "a-b.MOV"]),
      ("../.x", ["IMG_1.HEIC", "IMG_1.MOV"], ["-.x.HEIC", "-.x.MOV"]),
      ("x", ["a.heic", "b.HEIC", "c.mov"], ["x.heic", "x 2.HEIC", "x.mov"]),
      ("x", ["a.heic", "b.heic", "c.heic", "c.mov"], ["x.heic", "x 2.heic", "x 3.heic", "x.mov"]),
      ("", ["a.heic", "a.HEIC", "c.mov"], ["a.heic", "a 2.HEIC", "c.mov"]),
      (nil, ["IMG_1.HEIC", "IMG_1.MOV"], ["IMG_1.HEIC", "IMG_1.MOV"]),
      ("", ["IMG_1.HEIC", "IMG_1.MOV"], ["IMG_1.HEIC", "IMG_1.MOV"]),
      ("..", ["IMG_1.HEIC", "IMG_1.MOV"], ["IMG_1.HEIC", "IMG_1.MOV"]),
    ]
    for (name, files, wanted) in table {
      let parts = try LivePhoto.parts(of: files.map { URL(fileURLWithPath: "/live/\($0)") }, named: name)
      equal(parts.map(\.name), wanted, name ?? "no name")
      expect(parts.allSatisfy { $0.file.pathExtension == ($0.name as NSString).pathExtension }, "\(parts)")
    }

  }

  await test("a long name is cut between two characters, and leaves room for what the sender puts behind it") {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("lar-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: folder) }
    let outbox = try Outbox(at: folder)
    let own = String(repeating: "b", count: 240)
    let files = ["a.heic", "\(own).heic", "a.mov"].map { URL(fileURLWithPath: "/live/\($0)") }

    for character in ["b", "ä", "漢", "🎉", "👨‍👩‍👧‍👦"] {
      let long = "a" + String(repeating: character, count: 300)
      for name in [long, nil] {
        let parts = try LivePhoto.parts(of: files, named: name)
        let photo = UUID().uuidString
        let into = try outbox.begin(photo)
        for part in parts { try Data("abc".utf8).write(to: into.appendingPathComponent(part.name)) }
        try outbox.keep(photo)
        for file in try outbox.files(of: photo, besides: []) { _ = try outbox.rest(of: file, from: 1) }

        guard name != nil else { continue }
        let stem = (parts[0].name as NSString).deletingPathExtension
        expect(stem.count > 1 && Array(long).starts(with: Array(stem)), "\(stem) is cut inside a character")
      }
    }
  }

  await test("the person reads the app's words when iOS shows no picker") {
    equal((NotShown() as Error).localizedDescription, "The photo picker didn’t open. Try again.")
    equal((Unread() as Error).localizedDescription, "Your uploads can’t be read right now. Try again.")
  }

  await test("what failed is no part of how far the sending is") {
    let owner = Owner(core: "s", userId: "u")
    let item = { (photo: String, stage: Stage) in
      var item = Item(owner: owner, photo: photo, place: 1, name: "a")
      item.stage = stage
      return item
    }
    let lost = (0..<3).map { item("lost \($0)", .failed(Trouble(.empty))) }
    let sent = item("sent", .done(.uploaded))
    let left = item("left", .ready)
    equal(Progress(lost, sent: [:], isAway: false).share, 0)
    equal(Progress(lost + [left], sent: [:], isAway: false).share, 0)
    equal(Progress(lost + [sent, left], sent: [:], isAway: false).share, 0.5)
    equal(Progress(lost + [sent], sent: [:], isAway: false).share, 1)
  }

  await test("an address is the same however it is written, as in the app's JavaScript") {
    let table = [
      ("HTTP://Lar.Test:80/", "http://lar.test"), ("https://lar.test:443//", "https://lar.test"),
      ("https://lar.test:8443/Convex/", "https://lar.test:8443/Convex"), ("http://[FE80::1]:3210", "http://[fe80::1]:3210"),
    ]
    for (written, wanted) in table { equal(normal(written), wanted) }
    equal(Owner(core: "HTTPS://lar.test/convex/", userId: "u"), Owner(core: "https://lar.test/convex", userId: "u"))
  }

  await test("the name of a task says whose it is") {
    for name in [TaskName.file("a-b", attempt: 3), .knock("c")] { equal(TaskName(name.description), name) }
    equal(TaskName("anything"), nil)
  }
}
