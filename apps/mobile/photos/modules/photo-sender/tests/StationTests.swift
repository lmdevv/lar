import Foundation

/// A phone on which Ann picked a photo that iOS has, and the app was ended. Its files can't be opened.
private func phone() async -> Phone {
  let phone = Phone()
  phone.launch()
  await phone.signIn("ann")
  await phone.add(TestPick(("a.jpg", drawn(1))))
  await phone.settle()
  phone.launch { chmod($0.path, 0) }
  return phone
}

/// Lets the files be opened, and the sender go on with what it finds.
private func open(_ phone: Phone) async throws -> Sender {
  chmod(phone.disk.path, 0o700)
  let sender = try phone.station.sender()

  await sender.resume()
  await sender.rests(in: phone.life)
  return sender
}

func stationTests() async {
  await test("signing in needs no room for files") {
    let phone = Phone()
    phone.launch { chmod($0.path, 0) }
    expect((try? phone.station.sender()) == nil, "no files")
    let tokens = phone.server.signIn("ann")
    try? await phone.station.signIn(tokens, server: phone.server.address, convexUrl: phone.server.core)
    equal(try await phone.keeper.record()?.tokens, tokens)
    chmod(phone.disk.path, 0o700)
  }

  await test("who signs in while the files can't be opened never sends another's") {
    let phone = await phone()
    try? await phone.station.signIn(phone.server.signIn("bob"), server: phone.server.address, convexUrl: phone.server.core)
    equal(phone.fileTasks, [], "tasks of Ann's;")

    let sender = try await open(phone)
    equal(await sender.progress().total, 0)
    equal(phone.outbox, [])
    equal(phone.fileTasks, [])
    equal(phone.server.vaults["bob"]?.count ?? 0, 0)
  }

  await test("the same person goes on once the files can be opened") {
    let phone = await phone()
    try? await phone.station.signIn(phone.server.signIn("ann"), server: phone.server.address, convexUrl: phone.server.core)
    let sender = try await open(phone)
    equal(await sender.progress().left.count, 1)
    equal(phone.fileTasks.count, 1)
  }

  await test("signing out while the files can't be opened comes to an end, and they go at the next chance") {
    let phone = await phone()
    do { try await phone.station.forget() } catch { expect(false, "threw \(error)") }
    equal(try await phone.keeper.record(), nil)
    equal(phone.fileTasks, [])

    // Also when the same person is back before then.
    try? await phone.station.signIn(phone.server.signIn("ann"), server: phone.server.address, convexUrl: phone.server.core)
    let sender = try await open(phone)
    equal(await sender.progress().total, 0)
    equal(phone.outbox, [])
  }

  await test("signing out ends the tasks also when no files can be made") {
    let phone = await phone()
    let parent = phone.disk.deletingLastPathComponent()
    chmod(parent.path, 0o500)
    try? await phone.station.forget()
    chmod(parent.path, 0o700)
    equal(phone.fileTasks, [])
  }

  await test("what a sign-out could not open stays gone when the app is ended next") {
    let phone = await phone()
    try? await phone.station.forget()
    chmod(phone.disk.path, 0o700)
    phone.launch { chmod($0.path, 0) }
    // The same person is back before the files can be opened.
    try? await phone.station.signIn(phone.server.signIn("ann"), server: phone.server.address, convexUrl: phone.server.core)
    let sender = try await open(phone)
    equal(await sender.progress().total, 0)
    equal(phone.outbox, [])
    equal(phone.fileTasks, [])
  }

  await test("what a sign-out set aside is deleted once it can be") {
    let phone = await phone()
    try? await phone.station.forget()
    let parent = phone.disk.deletingLastPathComponent()
    let aside = { () -> [String] in
      let names = (try? FileManager.default.contentsOfDirectory(atPath: parent.path)) ?? []
      return names.filter { $0.contains(".gone-") }.map { parent.appendingPathComponent($0).path }
    }
    equal(aside().count, 1)
    for path in aside() { chmod(path, 0o700) }
    let (keeper, tasks) = (phone.keeper!, TestTasks(system: phone.system, life: phone.life))
    let next = Station(keeper: keeper, folder: phone.disk, tasks: tasks) { queue, outbox in
      Sender(keeper: keeper, line: TestLine(server: phone.server, life: phone.life), tasks: tasks, queue: queue, outbox: outbox)
    }
    _ = try next.sender()
    equal(aside(), [])
  }

  await test("a sign-out leaves files that are open in their place for who comes next") {
    let phone = Phone()
    phone.launch()
    await phone.signIn("ann")
    await phone.add(TestPick(("a.jpg", drawn(1))))
    try await phone.station.forget()
    expect(FileManager.default.fileExists(atPath: phone.disk.appendingPathComponent("queue.sqlite").path), "the queue")
    await phone.signIn("bob")
    await phone.add(TestPick(("b.jpg", drawn(2))))
    await phone.settle()
    phone.launch()
    equal(await phone.progress().left.count, 1)
  }

  await test("a move to another address that is cut short at any step leaves no task to the old one") {
    var step = 0
    var wasReached = true

    while wasReached {
      step += 1
      let phone = Phone()
      phone.limits.withSystem = 1
      phone.launch()
      await phone.signIn("ann")
      await phone.add(TestPick(("a.jpg", drawn(1))), TestPick(("b.jpg", drawn(2))))
      await phone.settle()
      phone.launch(killAt: step)
      await phone.signIn("ann", at: "http://second.test")
      await phone.settle()
      wasReached = phone.kills > 0

      phone.launch()
      await phone.run { await $0.resume() }
      await phone.settle()
      let address = try phone.vault.read()?.server
      for name in phone.system.names {
        let url = phone.system.job(name)?.request.url
        equal(url.map { "\($0.scheme!)://\($0.host!)" }, address, "step \(step) \(name)")
      }
    }
    expect(step > 5, "only \(step) steps")
  }

  await test("what was picked goes also when the keychain keeps the session") {
    let phone = Phone()
    phone.launch()
    await phone.signIn("ann")
    await phone.add(TestPick(("a.jpg", drawn(1))))
    await phone.settle()
    phone.vault.isLocked = true
    do {
      try await phone.station.forget()
      expect(false, "says nothing")
    } catch {}
    equal(phone.outbox, [])
    equal(phone.fileTasks, [])
  }
}
