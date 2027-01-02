import Foundation

private let page = Data("<html>Welcome to the hotel</html>".utf8)
private let pages = [Reply(status: 200, body: page), Reply(status: 404, body: page), Reply(status: 403), Reply(status: 500, body: page)]

private func phone() async -> Phone {
  let phone = Phone()
  phone.launch()
  await phone.signIn("ann")
  return phone
}

private func isUpload(_ request: URLRequest) -> Bool { request.url!.path.hasPrefix(Requests.path) }

/// Lets a day go by, in which iOS does all that it is asked.
private func day(on phone: Phone) async {
  for hour in 0..<50 {
    await phone.settle()
    phone.clock.move(by: hour < 20 ? 20 : 2200)
    for name in phone.system.names { await phone.work(on: name) }
  }
  await phone.settle()
}

func networkTests() async {
  await test("whatever answers on another network, the photos wait, and go on at home") {
    for stranger in pages {
      let phone = await phone()
      await phone.add(TestPick(("a.jpg", drawn(1))), TestPick(("b.jpg", drawn(2))))
      await phone.settle()
      phone.server.stranger = stranger
      await phone.add(TestPick(("c.jpg", drawn(3))))
      await day(on: phone)

      let progress = await phone.progress()
      equal(progress.failures.map(\.reason), [], "\(stranger.status) failed;")
      expect(progress.away, "\(stranger.status) is away")

      phone.server.stranger = nil
      expect(await phone.finish(), "\(stranger.status) came to an end")
      equal(phone.server.vaults["ann"]?.count, 3, "\(stranger.status)")
    }
  }

  await test("what another network answered is not believed when it is heard at home") {
    for stranger in pages + [Reply(status: 413)] {
      let phone = await phone()
      await phone.add(TestPick(("a.jpg", drawn(1))), TestPick(("b.jpg", drawn(2))))
      await phone.settle()
      let name = phone.fileTasks[0]
      _ = phone.system.take(name)
      await phone.run { await $0.taskEnded(name, stranger) }
      expect(await phone.finish(), "\(stranger.status) came to an end")
      equal(phone.server.vaults["ann"]?.count, 2, "\(stranger.status)")
    }
  }

  await test("the answers of one network after another don't add up") {
    let phone = await phone()
    for nth in 0..<6 { await phone.add(TestPick(("\(nth).jpg", drawn(50 + nth)))) }
    for trip in 0..<5 {
      phone.server.stranger = nil
      phone.clock.move(by: 61)
      await phone.settle()
      equal(phone.fileTasks.count, 6, "at home before trip \(trip)")
      phone.server.stranger = pages[1]
      for name in phone.fileTasks { await phone.work(on: name) }
      for _ in 0..<5 {
        phone.clock.move(by: 61)
        await phone.settle()
      }
    }
    phone.server.stranger = nil
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 6)
  }

  await test("another network is told one person's token once, and then asked for its health alone") {
    let phone = await phone()
    for nth in 0..<30 { await phone.add(TestPick(("\(nth).jpg", drawn(50 + nth)))) }
    await phone.settle()
    phone.server.stranger = pages[0]
    for name in phone.fileTasks.prefix(20) { await phone.work(on: name) }
    for _ in 0..<60 {
      phone.clock.move(by: 10)
      await phone.settle()
    }
    let told = phone.server.strangers.filter { $0.httpMethod != "GET" }.count
    expect(told <= 2, "told \(told) times")
    // Ten minutes: 1, 2, 4, 8, 16, and 32 s, and then a minute each.
    let asked = phone.server.strangers.count - told
    expect(asked < 20, "asked \(asked) times")

    phone.server.stranger = nil
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 30)
  }

  await test("a proxy of the server's own that takes no photos is named") {
    let html = Data("<html>nginx</html>".utf8)
    let table: [(Reason, @Sendable (URLRequest) -> Reply?)] = [
      (.address, { isUpload($0) ? Reply(status: 404, body: html) : nil }),
      (.address, { $0.httpMethod == "PATCH" ? Reply(status: 405, body: html) : nil }),
      (.server, { isUpload($0) ? Reply(status: 200, body: html) : nil }),
      (.large, { $0.httpMethod == "PATCH" && $0.httpBody?.isEmpty != true ? Reply(status: 413, body: html) : nil }),
    ]
    for (reason, proxy) in table {
      let phone = await phone()
      phone.server.proxy = proxy
      await phone.add(TestPick(("a.jpg", drawn(1))), TestPick(("b.jpg", drawn(2))))
      expect(await phone.finish(), "\(reason) came to an end")
      equal(await phone.progress().failures.map(\.reason), [reason, reason])
    }
  }

  await test("only Lar's own health counts as reaching the server") {
    for body in [#"{"status":"ok"}"#, "<html>", ""] {
      let phone = await phone()
      phone.server.stranger = Reply(status: 200, body: Data(body.utf8))
      await phone.add(TestPick(("a.jpg", drawn(1))))
      await day(on: phone)
      let waits = phone.system.names.compactMap(phone.system.job).map { $0.notBefore.timeIntervalSince(phone.clock.now) }
      expect(waits.count == 1 && waits[0] > 1000, "knocks ever more seldom, not \(waits)")
    }
  }
}
