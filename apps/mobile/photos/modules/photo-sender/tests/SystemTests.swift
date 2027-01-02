import Foundation

/// A server inside the app that answers each request with a page and a header of its own.
private final class Stub: URLProtocol {
  nonisolated(unsafe) static var retryAfter = "1"
  nonisolated(unsafe) static var page = Data()
  static let isAsked = Box<Int>()

  override class func canInit(with _: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    Stub.isAsked.value = (Stub.isAsked.value ?? 0) + 1
    let head = HTTPURLResponse(
      url: request.url!, statusCode: 503, httpVersion: nil, headerFields: ["Retry-After": Stub.retryAfter])!
    client?.urlProtocol(self, didReceive: head, cacheStoragePolicy: .notAllowed)
    for _ in 0..<4 { client?.urlProtocol(self, didLoad: Stub.page) }
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}

  static var configuration: URLSessionConfiguration {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [Stub.self]
    return configuration
  }
}

private final class Ears: TaskListener {
  let reply = Box<Reply>()

  func task(_ name: TaskName, ended reply: Reply) { self.reply.value = reply }
  func task(_ name: TaskName, sent bytes: Int64) {}
  func toldAll() {}
}

/// What iOS's own tasks hear when somebody answers with `page` and `retryAfter`.
private func heard(_ page: Data = Data(), retryAfter: String = "1") async throws -> Reply {
  (Stub.page, Stub.retryAfter) = (page, retryAfter)
  let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: file) }
  try Data("photo".utf8).write(to: file)

  let ears = Ears()
  let tasks = SystemTasks(Stub.configuration, listener: ears)
  tasks.upload(Requests.send("u", from: 0, at: "http://lar.test", token: "t"), file: file, bytes: 5, as: .file("a", attempt: 1))
  while ears.reply.value == nil { try await Task.sleep(nanoseconds: 100_000) }
  return ears.reply.value!
}

/// What iOS gives the app to stay awake, by its numbers.
@MainActor private final class TestTime {
  var held: [Int: @MainActor () -> Void] = [:]
  var asked = 0
  var hasAny = true

  nonisolated init() {}

  func give(_ end: @escaping @MainActor () -> Void) -> Int? {
    guard hasAny else { return nil }
    asked += 1
    held[asked] = end
    return asked
  }

  /// The time is up for all that is held.
  func ends() { for id in held.keys.sorted() { held[id]?() } }
}

/// Lets what was put on the main queue run.
private func turn() async { await withCheckedContinuation { next in DispatchQueue.main.async { next.resume() } } }

func systemTests() async {
  await test("what needs the app awake gives all time back before it is up, and has some again once there is more") {
    let time = TestTime()
    let awake = Awake(ask: { time.give($0) }, giveBack: { time.held[$0] = nil })
    let (one, other) = (awake.stay(), awake.stay())
    await turn()
    equal(await time.held.count, 2)

    await time.ends()
    equal(await time.held.count, 0, "iOS would end the app;")
    let late = awake.stay()
    await turn()
    equal(await time.asked, 2, "iOS ends an app that asks for more;")

    // One is through by the time that the app is shown again.
    one()
    await turn()
    await awake.renew()
    equal(await time.held.count, 2, "the two that still need it;")
    await awake.renew()
    equal(await time.asked, 4, "they have some already;")
    other()
    late()
    await turn()
    equal(await time.held.count, 0)
    await awake.renew()
    equal(await time.asked, 4, "nobody needs it any more;")

    await MainActor.run { time.hasAny = false }
    let refused = awake.stay()
    await turn()
    refused()
    await turn()
    await MainActor.run { time.hasAny = true }
    await awake.renew()
    equal(await time.held.count, 0)

    // iOS's word that the time is up comes once the hold ended.
    let done = awake.stay()
    await turn()
    let isUp = await time.held.values.first!
    done()
    await turn()
    await isUp()
    await awake.renew()
    equal(await time.held.count, 0, "what is through holds on for good;")
  }

  await test("a server may say how long to wait, and nobody may say for ever") {
    let table: [(String, TimeInterval?)] = [
      ("7", 7), ("0", 0), ("-1", nil), ("nan", nil), ("inf", nil), ("1e400", nil), ("soon", nil), ("1e30", 600), ("86400", 600),
    ]
    for (said, wanted) in table { equal(try await heard(retryAfter: said).retryAfter, wanted, said) }
  }

  await test("a page that somebody answers with is read no further than any answer of Lar's goes") {
    let page = Data(repeating: 65, count: 100_000)
    equal(try await heard(page).body.count, 1 << 16)
    equal(try await heard(Data("ab".utf8)).body.count, 8)

    let line = QuickLine(Stub.configuration)
    for (page, wanted) in [(page, 1 << 16), (Data("ab".utf8), 8)] {
      Stub.page = page
      equal(await line.send(Requests.health(at: "http://lar.test")).body.count, wanted, "a short line;")
    }
  }

  await test("what was called off sends nothing") {
    Stub.page = Data("ab".utf8)
    let before = Stub.isAsked.value
    let isCalledOff = Flag()
    let asks = Task {
      while !isCalledOff.isSet { await Task.yield() }
      return await QuickLine(Stub.configuration).send(Requests.health(at: "http://lar.test"))
    }
    asks.cancel()
    isCalledOff.set()
    equal(await asks.value, .none)
    equal(Stub.isAsked.value, before, "requests")
  }

  await test("waiting for a time that never comes can be called off") {
    for never in [Date.distantFuture, Date(timeIntervalSinceReferenceDate: .infinity)] {
      let waits = Task { await SystemClock().sleep(until: never) }
      waits.cancel()
      await waits.value
    }
    await SystemClock().sleep(until: .distantPast)
  }
}
