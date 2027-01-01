import Foundation

private let still = drawn(1)
private let clip = drawn(2, bytes: 200)

/// A phone that `user` is signed in on.
private func phone(of user: String = "ann", atOnce: Int = 1) async -> Phone {
  let phone = Phone()
  phone.limits.atOnce = atOnce
  phone.launch()
  await phone.signIn(user)
  return phone
}

private func live(_ phone: Phone) -> TestPick {
  TestPick(("IMG_1.HEIC", still), ("IMG_1.MOV", clip), life: phone.life)
}

/// Hands over its file only when it may.
private struct Slow: Pick {
  let name = "slow.jpg"
  let isReading: Flag
  let mayEnd: Flag
  var isReadAgain = Flag()

  func read(into folder: URL) async throws {
    if !isReading.takes() { isReadAgain.set() }
    while !mayEnd.isSet { try await Task.sleep(nanoseconds: 100_000) }
    try still.write(to: folder.appendingPathComponent(name))
  }
}

private struct Nothing: Pick {
  let name = "nothing.jpg"

  func read(into folder: URL) async throws {}
}

func senderTests() async {
  await test("sends a photo and a live photo whole, and keeps no copy") {
    let phone = await phone()
    await phone.add(TestPick(("IMG_2.HEIC", drawn(3))), live(phone))

    expect(await phone.finish(), "came to an end")
    equal(Set(phone.server.vaults["ann"]!.keys), [sha(drawn(3)), sha(still), sha(clip)])
    let progress = await phone.progress()
    equal(progress.total, 2, "photos")
    equal(progress.uploaded, 2, "uploaded")
    equal(phone.outbox, [], "outbox")
    equal(phone.system.names, [], "tasks")
  }

  await test("copies all that was picked before it sends any") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", still)), TestPick(("b.jpg", clip)), TestPick(("c.jpg", drawn(3))))
    while phone.server.log.isEmpty { try await Task.sleep(nanoseconds: 20_000) }
    phone.launch()
    expect(await phone.finish())
    equal(await phone.progress().failed, 0)
    equal(phone.server.vaults["ann"]?.count, 3)
  }

  await test("opening the app asks a server at once that was away") {
    let phone = await phone()
    phone.server.isDown = true
    await phone.add(TestPick(("a.jpg", still)))
    for _ in 0..<8 {
      await phone.settle()
      phone.clock.move(by: 64)
    }
    await phone.settle()
    phone.server.isDown = false
    equal(phone.fileTasks, [])
    await phone.run { await $0.resume() }
    await phone.settle()
    equal(phone.fileTasks.count, 1, "tasks")
  }

  await test("a task that is cut goes on from what the server has") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", clip)))
    await phone.settle()
    await phone.work(on: phone.system.names[0], .cut)
    phone.clock.move(by: 2)
    await phone.settle()

    let job = phone.system.names.compactMap(phone.system.job).first { $0.request.httpMethod == "PATCH" }
    equal(job?.request.url?.query, "from=100")
    equal(job?.request.value(forHTTPHeaderField: "Upload-Offset"), nil, "iOS goes on only without an offset;")
    equal(job?.file, clip.suffix(100))
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?[sha(clip)], false)
  }

  await test("a task that ended unseen is asked about, and not sent again") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", still)))
    await phone.settle()
    let task = phone.fileTasks[0]
    await phone.work(on: task, .unseen)
    phone.server.isDown = true
    await phone.run { await $0.taskSent(task, 32) }
    equal(await phone.progress().left[0].share, nil, "the share that arrived;")
    phone.server.isDown = false
    expect(await phone.finish())
    equal(phone.server.log.filter { $0.hasPrefix("PATCH") }.count, 2, "one that sent, one that asked;")
    equal(await phone.progress().uploaded + phone.progress().had, 1)
  }

  await test("events that come twice, late, or from an older task change nothing") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", clip)))
    await phone.settle()
    let first = phone.system.names[0]
    await phone.work(on: first, .cut)
    phone.clock.move(by: 2)
    await phone.settle()
    let names = phone.system.names

    for status in [0, 401, 403, 404, 409, 413, 422, 423, 500, 503, 507] {
      await phone.run { await $0.taskEnded(first, phone.server.refuse(status, "internal")) }
    }
    await phone.settle()
    equal(phone.system.names, names, "tasks")
    equal(await phone.progress().failed, 0, "failed")

    expect(await phone.finish { .doubled })
    equal(await phone.progress().uploaded, 1)
  }

  await test("what one person picked is never sent as another") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", still)), TestPick(("b.jpg", clip)))
    await phone.settle()
    let job = phone.system.names[0]
    let late = phone.server.answer(phone.system.job(job)!.request, file: Data())

    await phone.signIn("bob")
    await phone.run { await $0.taskEnded(job, late) }
    equal(phone.outbox, [], "outbox")
    equal(await phone.progress().total, 0, "photos")
    expect(await phone.finish())
    equal(phone.server.vaults["bob"]?.count ?? 0, 0, "bob has")
    equal(phone.fileTasks, [], "tasks")
  }

  await test("another person on a phone that was ended finds nothing of the first") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", still)))
    await phone.settle()
    // The keychain has the next person, and the app was ended before the files were forgotten.
    let keeper = phone.keeper!
    try await keeper.save(phone.server.signIn("bob"), server: phone.server.address, convexUrl: "x")
    phone.launch()
    await phone.settle()
    equal(phone.outbox, [])
    equal(phone.system.names, [])
    equal(await phone.progress().total, 0)
  }

  await test("the same person's id on another server is another person") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", still)))
    await phone.settle()
    let keeper = phone.keeper!
    try await keeper.save(phone.server.signIn("ann"), server: "http://other.test", convexUrl: "http://other.test/convex")
    await phone.run { await $0.handTo(Owner(core: "http://other.test/convex", userId: "ann"), at: "http://other.test", in: "other") }
    equal(await phone.progress().total, 0)
    equal(phone.system.names, [])
  }

  await test("the same person at another address of the server goes on there") {
    let phone = await phone()
    phone.limits.withSystem = 1
    phone.launch()
    await phone.add(TestPick(("a.jpg", clip)), TestPick(("b.jpg", still)))
    await phone.settle()
    let before = phone.system.names
    equal(before.count, 2, "one file and a knock;")

    try await phone.keeper.letGo()
    await phone.signIn("ann", at: "http://second.test")
    await phone.settle()
    expect(Set(phone.system.names).isDisjoint(with: before), "the old tasks are over")
    let hosts = phone.system.names.compactMap(phone.system.job).map { $0.request.url?.host }
    equal(hosts, ["second.test", "second.test"])
    // iOS says so of the old one later, which is no news of the server.
    await phone.run { await $0.taskEnded(before.first { $0 != before.last }!, .none) }
    equal(await phone.progress().away, false)
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 2)
  }

  await test("a session that is let go of ends its tasks at once, also when the app is killed meanwhile") {
    for isKilled in [false, true] {
      let phone = await phone()
      phone.limits.withSystem = 1
      phone.launch()
      await phone.add(TestPick(("a.jpg", clip)), TestPick(("b.jpg", still)))
      await phone.settle()
      equal(phone.system.names.count, 2, "one file and a knock;")

      if isKilled { try await phone.keeper.letGo() } else { await phone.letGo() }
      if isKilled { phone.launch() }
      _ = await phone.progress()
      equal(phone.system.names, [], "tasks at once")
      await phone.run { await $0.resume() }
      await phone.settle()
      equal(phone.system.names, [], "tasks")
      equal(await phone.progress().left.count, 2, "they wait;")
    }
  }

  await test("what was being cut for the old address is not sent there") {
    let phone = await phone()
    let long = Data(count: 96 << 20)
    await phone.add(TestPick(("a.jpg", long)))
    await phone.settle()
    await phone.work(on: phone.fileTasks[0], .cut)
    phone.clock.move(by: 2)
    expect(await phone.eventually { phone.outbox.contains { $0.contains(".lar-from-") } }, "it is cut")

    await phone.letGo()
    await phone.signIn("ann", at: "http://second.test")
    await phone.settle()
    let hosts = phone.fileTasks.compactMap(phone.system.job).map { $0.request.url?.host }
    equal(hosts, ["second.test"])
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 1)
  }

  await test("a part that was being cut for a session that is let go of goes") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", Data(count: 96 << 20))))
    await phone.settle()
    await phone.work(on: phone.fileTasks[0], .cut)
    phone.clock.move(by: 2)
    let isCut = { phone.outbox.contains { $0.contains(".lar-from-") } }
    expect(await phone.eventually(isCut), "it is cut")
    await phone.letGo()
    expect(await phone.eventually { !isCut() }, "the part goes")
    equal(phone.outbox.filter { $0.hasSuffix(".jpg") }.count, 1)
  }

  await test("what iOS says late of a task to the old address counts for nothing") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", clip)))
    await phone.settle()
    let old = phone.fileTasks[0]
    await phone.letGo()
    phone.server.stranger = Reply(status: 404)
    await phone.signIn("ann", at: "http://second.test")
    await phone.settle()

    let asked = { phone.server.strangers.filter { $0.httpMethod != nil && $0.httpMethod != "GET" }.count }
    let before = asked()
    await phone.run { await $0.taskSent(old, 150) }
    equal(await phone.progress().left[0].share, nil, "the share that arrived;")
    for reply in [phone.server.refuse(404, "not_found"), phone.server.refuse(500, "internal"), Reply(status: 200, body: Data(#"{"kind":"done"}"#.utf8))] {
      await phone.run { await $0.taskEnded(old, reply) }
      await phone.settle()
    }
    equal(asked(), before, "questions with a token to a stranger;")
    equal(await phone.progress().uploaded, 0)
    phone.server.stranger = nil

    // Nor once there is a new task.
    phone.clock.move(by: 61)
    await phone.settle()
    equal(phone.fileTasks.count, 1)
    await phone.run { await $0.taskSent(old, 150) }
    equal(await phone.progress().left[0].share, nil, "the share that arrived since;")
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 1)
  }

  await test("a late end of an old task leaves the new one's file alone") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", Data(count: 96 << 20))))
    await phone.settle()
    let old = phone.fileTasks[0]
    await phone.work(on: old, .cut)
    await phone.letGo()
    await phone.signIn("ann", at: "http://second.test")
    expect(await phone.eventually { phone.outbox.contains { $0.contains(".lar-from-") } }, "it is cut")
    await phone.run { await $0.taskEnded(old, .none) }
    await phone.settle()
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 1)
  }

  await test("a session that the server refused ends its tasks when the app opens") {
    let phone = await phone()
    phone.limits.withSystem = 1
    phone.launch()
    await phone.add(TestPick(("a.jpg", clip)), TestPick(("b.jpg", still)))
    await phone.settle()
    equal(phone.system.names.count, 2, "one file and a knock;")

    let held = try phone.vault.read()!.tokens!
    phone.server.endSession(of: held)
    equal(await phone.keeper.renew(held), .refused)
    phone.launch()
    _ = await phone.progress()
    equal(phone.system.names, [], "tasks at once")
    await phone.run { await $0.resume() }
    await phone.settle()
    equal(phone.system.names, [], "tasks")
    equal(await phone.progress().left.count, 2, "they wait;")
    await phone.signIn("ann")
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 2)
  }

  await test("what iOS hands over late belongs to who picked it, and is nobody's once they signed out") {
    typealias Meanwhile = (what: String, stays: Bool, act: @Sendable (Phone) async -> Void)
    let signsOut: @Sendable (Phone) async -> Void = { phone in
      let station = phone.station!
      await phone.run { _ in try? await station.forget() }
    }
    let table: [Meanwhile] = [
      ("nothing", true, { _ in }),
      ("the session ends", true, { await $0.letGo() }),
      ("the session ends, and she signs in again", true, { await $0.letGo(); await $0.signIn("ann") }),
      ("she signs out", false, signsOut),
      ("she signs out, and in again", false, { await signsOut($0); await $0.signIn("ann") }),
      ("she signs out, and Bob in", false, { await signsOut($0); await $0.signIn("bob") }),
      ("the session ends, and Bob signs in", false, { await $0.letGo(); await $0.signIn("bob") }),
      ("Bob signs in, and she again", false, { await $0.signIn("bob"); await $0.signIn("ann") }),
    ]

    for (what, stays, act) in table {
      let phone = await phone()
      let (isOpen, mayAnswer, isAdded) = (Flag(), Flag(), Flag())
      Task { [sender = phone.sender!] in
        let picked = try? await sender.add {
          isOpen.set()
          while !mayAnswer.isSet { try await Task.sleep(nanoseconds: 100_000) }
          return [TestPick(("a.jpg", still))]
        }
        equal(picked, true, what)
        isAdded.set()
      }
      expect(await phone.eventually { isOpen.isSet }, what)
      await act(phone)
      mayAnswer.set()
      expect(await phone.eventually { isAdded.isSet }, what)
      await phone.settle()

      equal(await phone.progress().total, stays ? 1 : 0, what)
      equal(phone.outbox.isEmpty, !stays, what)
      // Whoever comes now finds their own, and nobody else's.
      await phone.signIn("ann")
      expect(await phone.finish(), what)
      equal(phone.server.vaults["ann"]?.count ?? 0, stays ? 1 : 0, what)
      equal(phone.server.vaults["bob"]?.count ?? 0, 0, what)
    }
  }

  await test("the app is held awake while the picker is open and until a copy is made, without a gap") {
    let phone = await phone()
    let (inPicker, hasPicked) = (Box<Int>(), Box<Bool>())
    await phone.run { [holds = phone.holds] in
      hasPicked.value = try? await $0.add {
        inPicker.value = holds.now
        return [TestPick(("a.jpg", still))]
      }
    }
    await phone.settle()
    equal(inPicker.value, 1)
    equal(hasPicked.value, true)
    expect(!phone.outbox.isEmpty, "a copy")
    equal(phone.holds.now, 0)
    equal(phone.holds.timesOver, 1)

    // Nothing holds it any more when nothing came of the picker.
    await phone.run { hasPicked.value = try? await $0.add { [] } }
    equal(hasPicked.value, false)
    await phone.run { _ = try? await $0.add { throw CocoaError(.userCancelled) } }
    equal(phone.holds.now, 0)
  }

  await test("a photo that is dropped while the session renews is not sent") {
    let phone = await phone()
    let (isRenewing, mayEnd) = (Flag(), Flag())
    phone.during = { request in
      guard request.url!.path.hasPrefix("/convex"), isRenewing.takes() else { return }
      while !mayEnd.isSet { try? await Task.sleep(nanoseconds: 100_000) }
    }
    phone.launch()
    phone.clock.move(by: 700)
    await phone.add(TestPick(("a.jpg", still)))
    expect(await phone.eventually { isRenewing.isSet })
    await phone.run { await $0.stop() }
    mayEnd.set()
    await phone.settle()
    for _ in 0..<50 { await phone.run { _ in try? await Task.sleep(nanoseconds: 100_000) } }
    equal(phone.server.log.filter { $0.contains(Requests.path) }, [], "requests")
  }

  await test("a photo that arrived after all is not sent again by a step that was under way") {
    let phone = await phone()
    let (isRenewing, mayEnd) = (Flag(), Flag())
    phone.during = { [clock = phone.clock] request in
      // The token ends between the question how far the file is and the next step.
      if request.url!.path.hasPrefix(Requests.path + "/") { clock.move(by: 700) }
      guard request.url!.path.hasPrefix("/convex"), isRenewing.takes() else { return }
      while !mayEnd.isSet { try? await Task.sleep(nanoseconds: 100_000) }
    }
    phone.launch()
    await phone.add(TestPick(("a.jpg", clip)))
    await phone.settle()
    let task = phone.fileTasks[0]
    _ = phone.system.take(task)
    await phone.run { await $0.taskEnded(task, .none) }
    phone.clock.move(by: 2)
    expect(await phone.eventually { isRenewing.isSet })

    // Its copy can't be deleted, so the step would have something to send.
    let copy = phone.disk.appendingPathComponent("outbox/" + phone.outbox.first { $0.hasSuffix(".jpg") }!)
    chmod(copy.deletingLastPathComponent().path, 0o500)
    let done = Reply(status: 200, body: Data(#"{"kind":"done","photoId":"p","had":false,"restored":false}"#.utf8))
    await phone.run { await $0.taskEnded(task, done) }
    mayEnd.set()
    await phone.settle()
    for _ in 0..<50 { await phone.run { _ in try? await Task.sleep(nanoseconds: 100_000) } }
    chmod(copy.deletingLastPathComponent().path, 0o700)
    equal(phone.fileTasks, [])
    equal(await phone.progress().uploaded, 1)
  }

  await test("what becomes due while the app looks what is due is not forgotten") {
    for reply in [Reply(status: 500, body: Data(#"{"code":"internal","message":"No"}"#.utf8)), .none] {
      for reads in 0..<8 {
        let phone = await phone()
        await phone.add(TestPick(("a.jpg", clip)))
        await phone.settle()
        let task = phone.fileTasks[0]
        _ = phone.system.take(task)
        await phone.run { await $0.taskEnded(task, reply) }
        let before = phone.server.log.count

        // It waits for a second, which is over after so many looks at the clock.
        phone.clock.move(by: 0.995 - Double(reads) * 0.01)
        phone.clock.tick = 0.01
        await phone.run { await $0.afterwards {} }
        phone.clock.tick = 0
        phone.clock.move(by: 1)
        expect(await phone.eventually { phone.server.log.count > before }, "asked after \(reads) looks, \(reply.status)")
        await phone.settle()
      }
    }
  }

  await test("signing in asks the server once for a file, with the new session") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", clip)))
    await phone.settle()
    await phone.letGo()
    let before = phone.server.log.count
    await phone.signIn("ann", at: "http://second.test")
    await phone.settle()
    equal(phone.server.log.dropFirst(before).filter { !$0.contains("/api/health") }.count, 1)
  }

  await test("another address is asked at once, whatever was waited for at the last one") {
    let phone = await phone()
    phone.server.isDown = true
    await phone.add(TestPick(("a.jpg", clip)))
    for _ in 0..<6 {
      await phone.settle()
      phone.clock.move(by: 64)
    }
    await phone.settle()
    await phone.letGo()
    phone.server.isDown = false
    await phone.signIn("ann", at: "http://second.test")
    await phone.settle()
    equal(phone.fileTasks.count, 1)
  }

  await test("whether Lar was at the old address is no news of the new one") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", clip)))
    await phone.settle()
    let (isAsking, mayAnswer) = (Flag(), Flag())
    phone.during = { request in
      guard request.url!.host == "lar.test", request.url!.path == "/api/health" else { return }
      isAsking.set()
      while !mayAnswer.isSet { try? await Task.sleep(nanoseconds: 100_000) }
    }
    phone.launch()
    phone.server.isDown = true
    await phone.run { await $0.resume() }
    await phone.work(on: phone.fileTasks[0], .cut)
    phone.clock.move(by: 2)
    expect(await phone.eventually { isAsking.isSet })

    await phone.letGo()
    phone.server.isDown = false
    await phone.signIn("ann", at: "http://second.test")
    await phone.settle()
    mayAnswer.set()
    for _ in 0..<50 { await phone.run { _ in try? await Task.sleep(nanoseconds: 100_000) } }
    equal(await phone.progress().away, false)
  }

  await test("the knock goes to the new address too, also without a sign-out between") {
    let phone = await phone()
    phone.limits.withSystem = 1
    phone.launch()
    await phone.add(TestPick(("a.jpg", clip)), TestPick(("b.jpg", still)))
    await phone.settle()
    let owner = Owner(core: phone.server.core, userId: "ann")
    await phone.run { await $0.handTo(owner, at: "http://second.test", in: "second") }
    let knocks = phone.system.names.filter { if case .knock = $0 { return true } else { return false } }
    equal(knocks.compactMap(phone.system.job).map { $0.request.url?.host }, ["second.test"])
    await phone.settle()
  }

  await test("what is on its way to the old address is called off, and nothing follows it") {
    for path in ["/api/photos/uploads", "/api/health"] {
      let phone = Phone()
      let (isAsking, mayAnswer) = (Flag(), Flag())
      phone.limits.atOnce = 1
      phone.during = { request in
        guard request.url!.path == path, isAsking.takes() else { return }
        while !mayAnswer.isSet { try? await Task.sleep(nanoseconds: 100_000) }
      }
      phone.launch()
      await phone.signIn("ann")
      phone.server.stranger = Reply(status: 200, body: Data("<html>".utf8))
      if path == "/api/health" { phone.server.isDown = true }
      await phone.add(TestPick(("a.jpg", still)))
      if path == "/api/health" {
        await phone.settle()
        phone.clock.move(by: 2)
      }
      expect(await phone.eventually { isAsking.isSet }, path)

      await phone.letGo()
      equal(phone.server.calledOff.map { $0.url?.path }, [path])
      let before = phone.server.strangers.count
      mayAnswer.set()
      await phone.settle()
      for _ in 0..<50 { await phone.run { _ in try? await Task.sleep(nanoseconds: 100_000) } }
      equal(phone.server.strangers.count, before, "requests after \(path);")
    }
  }

  await test("all that is told says whose it is, and which comes last") {
    for seed in 0..<40 {
      var random = Seeded(UInt64(seed))
      let phone = Phone()
      phone.launch()
      var session: String?
      var asked: [Told] = []

      for nth in 0..<12 {
        switch Int.random(in: 0..<6, using: &random) {
        case 0: session = Claims(await phone.signIn(Bool.random(using: &random) ? "ann" : "bob").token)!.sessionId
        case 1:
          await phone.letGo()
          session = nil
        case 2:
          let station = phone.station!
          await phone.run { _ in try? await station.forget() }
          session = nil
        case 3: phone.launch()
        case 4: await phone.settle()
        default: await phone.add(TestPick(("\(seed) \(nth).jpg", drawn(nth))))
        }
        let told = await phone.sender.told()
        equal(told.session, session, "seed \(seed) step \(nth)")
        asked.append(told)
      }
      await phone.settle()
      // Nothing that is told names one person's photos in the session of another.
      var owners: [String: String] = [:]
      for told in phone.words.all + asked {
        for mark in Set(told.progress.left.map { $0.id.prefix(16) }) {
          guard let session = told.session else { continue }
          expect(owners[session] ?? String(mark) == mark, "seed \(seed): two persons in \(session)")
          owners[session] = String(mark)
        }
      }
    }
  }

  await test("who signs in hears of it, also when nobody's photos are there, and each word has a higher number") {
    let phone = Phone()
    phone.launch()
    let sessions = [await phone.signIn("ann"), await phone.signIn("bob")].map { Claims($0.token)!.sessionId }
    await phone.add(TestPick(("a.jpg", still)))
    await phone.settle()
    let words = phone.words.all
    equal(Set(words.compactMap(\.session)), Set(sessions))
    equal(words.last?.session, sessions[1])
    expect(zip(words, words.dropFirst()).allSatisfy { $0.nth < $1.nth }, "\(words.map(\.nth))")
    expect(await phone.sender.told().nth > words.last!.nth, "an answer is newer than what was told before")
  }

  await test("iOS hears at once that what it told was taken in, however much waits, and the steps hold the app awake") {
    let phone = await phone()
    let mayEnd = Flag()
    await phone.run { try? await $0.add((0..<300).map { SlowPick(name: "\($0).jpg", mayEnd: mayEnd) }) }

    let (isTold, held) = (Flag(), Box<Int>())
    Task { [sender = phone.sender!, holds = phone.holds] in
      await sender.afterwards {
        held.value = holds.now
        isTold.set()
      }
    }
    expect(await phone.eventually { isTold.isSet }, "iOS waits for the queue")
    expect(held.value ?? 0 > 0, "nothing holds the app awake")
    equal(await phone.progress().waiting, 300)
    mayEnd.set()
    await phone.run { await $0.stop() }
    await phone.settle()
    equal(phone.holds.now, 0, "holds")
  }

  await test("iOS hears that the app is done only once the next steps hold the app awake") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", still)))
    await phone.settle()
    _ = phone.system.take(phone.fileTasks[0])
    phone.launch()

    let held = Box<Int>()
    await phone.run { [holds = phone.holds] in await $0.afterwards { held.value = holds.now } }
    expect(held.value ?? 0 > 0, "nothing holds the app awake")
    await phone.settle()
  }

  await test("signing out midway ends the tasks and deletes the files") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", still)), live(phone))
    await phone.settle()
    let keeper = phone.keeper!
    await phone.run {
      await $0.handTo(nil, at: nil, in: nil)
      try? await keeper.forget()
    }
    await phone.settle()
    equal(phone.outbox, [])
    equal(phone.system.names, [])
    phone.launch()
    await phone.settle()
    equal(await phone.progress().total, 0)
  }

  await test("signing out leaves no name of a photo in the queue's file") {
    let phone = await phone()
    // So many that whole pages of the file are freed.
    for nth in 0..<40 { await phone.add(TestPick(("name \(nth).jpg", drawn(nth)))) }
    await phone.settle()
    let hasNames = {
      let file = try Data(contentsOf: phone.disk.appendingPathComponent("queue.sqlite"))
      return file.range(of: Data(".jpg".utf8)) != nil
    }
    expect(try hasNames(), "names are looked for where they are")
    await phone.run { await $0.handTo(nil, at: nil, in: nil) }
    expect(try !hasNames(), "none is left")
  }

  await test("a session that ended holds the photos until the same person is back") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", still)), TestPick(("b.jpg", clip)))
    phone.server.refresh = [:]
    for _ in 0..<5 {
      await phone.settle()
      for name in phone.system.names { await phone.work(on: name) }
      phone.clock.move(by: 700)
    }
    equal(phone.server.vaults["ann"]?.count ?? 0, 0, "sent without a session;")
    equal(await phone.progress().left.count, 2, "held")

    // What is picked before the app shows that the session ended is copied like the rest.
    await phone.add(TestPick(("c.jpg", drawn(3))))
    await phone.settle()
    phone.launch()
    await phone.signIn("ann")
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 3)
  }

  await test("a token that ends in iOS's queue costs a wake and no try") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", still)))
    for _ in 0..<30 {
      await phone.settle()
      phone.clock.move(by: 700)
      for name in phone.fileTasks { await phone.work(on: name) }
    }
    equal(await phone.progress().failed, 0)
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 1)
  }

  await test("a server out of reach is waited for without end") {
    let phone = await phone()
    phone.server.isDown = true
    await phone.add(TestPick(("a.jpg", still)))
    for _ in 0..<30 {
      await phone.settle()
      phone.clock.move(by: 4000)
      if let knock = phone.system.names.first { await phone.work(on: knock) }
    }
    let progress = await phone.progress()
    expect(progress.away && progress.going && progress.failed == 0, "\(progress)")
    phone.server.isDown = false
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 1)
  }

  await test("a full server fails what is as large, and sends what it can when it is tried again") {
    let phone = await phone()
    phone.server.isFull = true
    await phone.add(TestPick(("a.jpg", still)), TestPick(("b.jpg", clip)))
    expect(await phone.finish())
    var progress = await phone.progress()
    equal(progress.failures.map(\.reason), [.room, .room])
    equal(progress.failures[0].message, "Said so", "the server's own words;")
    equal(phone.server.log.filter { $0.hasPrefix("POST /api") }.count, 1, "asked")

    phone.server.isFull = false
    await phone.run { await $0.tryAgain() }
    expect(await phone.finish())
    progress = await phone.progress()
    equal(progress.uploaded, 2)
    equal(progress.failed, 0)
  }

  await test("says what was there already, what came back, and sends the same bytes once") {
    let phone = await phone()
    phone.server.vaults["ann"] = [sha(still): false, sha(clip): true]
    let new = drawn(9)
    await phone.add(
      TestPick(("a.jpg", still)), TestPick(("b.jpg", clip)), TestPick(("c.jpg", new)), TestPick(("d.jpg", new)))
    await phone.settle()
    equal(phone.fileTasks.count, 1, "tasks for the same bytes;")
    expect(await phone.finish())
    let progress = await phone.progress()
    equal([progress.uploaded, progress.had, progress.restored, progress.failed], [1, 2, 1, 0])
  }

  await test("a file that is empty, can't be read, or arrives broken says why") {
    let phone = await phone()
    await phone.add(
      TestPick(("empty.jpg", Data())), TestPick(("cloud.jpg", still), fails: true), TestPick(("c.jpg", clip)))
    for _ in 0..<2 {
      await phone.settle()
      phone.server.uploads = phone.server.uploads.mapValues { .init(id: $0.id, owner: $0.owner, sha: "other", size: $0.size) }
      for name in phone.system.names { await phone.work(on: name) }
    }
    expect(await phone.finish())
    let progress = await phone.progress()
    equal(progress.failures.map(\.reason), [.empty, .unread, .broken])
    equal(progress.again, 2)
    equal(progress.waiting, 2)
  }

  await test("stopping ends everything here and at the server") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", still)), TestPick(("b.jpg", clip)))
    await phone.settle()
    equal(phone.server.uploads.count, 2)
    await phone.run { await $0.stop() }
    expect(await phone.eventually { phone.server.uploads.isEmpty }, "given up at the server")
    await phone.settle()
    equal(phone.outbox, [])
    expect(await phone.eventually { phone.system.names.isEmpty }, "tasks")
    equal(await phone.progress().total, 0)
  }

  await test("stopping leaves what failed in the list") {
    let phone = await phone()
    phone.server.refusals = [(409, #"{"code":"conflict","message":"No more"}"#)]
    await phone.add(TestPick(("a.jpg", still)))
    expect(await phone.finish())
    await phone.add(TestPick(("b.jpg", clip)))
    await phone.settle()
    await phone.run { await $0.stop() }
    let progress = await phone.progress()
    equal([progress.total, progress.failed, progress.left.count], [1, 1, 0])
    equal(progress.failures.map(\.name), ["a.jpg"])
  }

  await test("dropping one photo leaves the others") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", still)), TestPick(("b.jpg", clip)))
    await phone.settle()
    let id = await phone.progress().left[0].id
    await phone.run { await $0.drop([id]) }
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.keys.map { $0 }, [sha(clip)])
  }

  await test("clearing takes out all that is over and leaves what goes") {
    let phone = await phone()
    phone.server.refusals = [(409, #"{"code":"conflict","message":"No more"}"#)]
    await phone.add(TestPick(("a.jpg", still)), TestPick(("b.jpg", clip)))
    expect(await phone.finish())
    equal(await phone.progress().failed, 1)
    await phone.add(TestPick(("c.jpg", drawn(5))))
    await phone.settle()
    await phone.run { await $0.clear() }
    let progress = await phone.progress()
    equal([progress.total, progress.failed, progress.left.count], [1, 0, 1])
    expect(await phone.finish())
    await phone.run { await $0.clear() }
    equal(await phone.progress().total, 0)
    equal(phone.outbox, [])
  }

  await test("reads no more than the outbox may hold, and goes on as room is made") {
    let phone = Phone()
    phone.limits.outbox = 200
    phone.launch()
    await phone.signIn("ann")
    let files = (0..<6).map { drawn(20 + $0, bytes: 100) }
    for (nth, file) in files.enumerated() { await phone.add(TestPick(("\(nth).jpg", file))) }
    await phone.settle()
    equal(phone.outbox.filter { $0.hasSuffix(".jpg") }.count, 2, "copies at once;")
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 6)
  }

  await test("an outbox full of what failed says so, and holds nothing up") {
    let phone = Phone()
    phone.limits.outbox = 100
    phone.launch()
    await phone.signIn("ann")
    phone.server.refusals = [(409, #"{"code":"conflict","message":"No more"}"#)]
    await phone.add(TestPick(("a.jpg", drawn(1, bytes: 100))), TestPick(("b.jpg", still)))
    expect(await phone.finish())
    equal(await phone.progress().failures.map(\.reason), [.refused, .phone])
  }

  await test("gives iOS no more files than the limit") {
    let phone = Phone()
    phone.limits.withSystem = 3
    phone.launch()
    await phone.signIn("ann")
    for nth in 0..<8 { await phone.add(TestPick(("\(nth).jpg", drawn(40 + nth)))) }
    await phone.settle()
    equal(phone.server.uploads.count, 3)
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 8)
  }

  await test("a copy that the end of the app left behind is deleted") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", still)))
    await phone.settle()
    let copy = phone.disk.appendingPathComponent("outbox").appendingPathComponent(phone.outbox.first { $0.hasSuffix("jpg") }!)
    await phone.work(on: phone.system.names[0])
    await phone.settle()
    try FileManager.default.createDirectory(at: copy.deletingLastPathComponent(), withIntermediateDirectories: true)
    try still.write(to: copy)
    try FileManager.default.createDirectory(
      at: phone.disk.appendingPathComponent("outbox/nobody.part"), withIntermediateDirectories: true)
    phone.launch()
    await phone.settle()
    equal(phone.outbox, [])
    equal(await phone.progress().uploaded, 1, "the count stays;")
  }

  await test("a phone that was not unlocked yet waits, and loses nothing") {
    let phone = await phone()
    await phone.add(TestPick(("a.jpg", still)))
    await phone.settle()
    phone.vault.isLocked = true
    phone.launch()
    await phone.settle()
    expect(!phone.outbox.isEmpty, "the copy is there")
    phone.vault.isLocked = false
    await phone.run { await $0.resume() }
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 1)
  }

  await test("what a request of someone who left finds out is nothing to who came") {
    enum Late: CaseIterable { case refused, away, renewal }
    for late in Late.allCases {
      let phone = Phone()
      phone.limits.atOnce = 1
      let (isAsking, mayAnswer) = (Flag(), Flag())
      phone.during = { request in
        guard request.url!.path != "/api/health", !isAsking.isSet else { return }
        isAsking.set()
        while !mayAnswer.isSet { try? await Task.sleep(nanoseconds: 100_000) }
      }
      phone.launch()
      await phone.signIn("ann")
      if late != .away { phone.server.refresh = [:] }
      if late == .renewal { phone.clock.move(by: 700) }
      phone.server.isDown = late == .away
      await phone.add(TestPick(("a.jpg", still)))
      expect(await phone.eventually { isAsking.isSet })

      // A renewal that is refused late may also be the same person's, who is back by then.
      phone.server.isDown = false
      let next = late == .renewal ? "ann" : "bob"
      await phone.signIn(next)
      await phone.add(TestPick(("b.jpg", clip)))
      mayAnswer.set()
      await phone.settle()
      equal(phone.fileTasks.count, late == .renewal ? 2 : 1, "\(late): tasks")
      expect(await phone.finish(), "\(late) came to an end")
      equal(phone.server.vaults[next]?[sha(clip)], false, "\(late)")
    }
  }

  await test("a photo that the phone still hands over for someone who left holds nobody up, and stays nowhere") {
    let phone = await phone()
    let (isReading, mayEnd) = (Flag(), Flag())
    await phone.run { try? await $0.add([Slow(isReading: isReading, mayEnd: mayEnd)]) }
    expect(await phone.eventually { isReading.isSet })

    await phone.signIn("bob")
    await phone.add(TestPick(("b.jpg", clip)))
    expect(await phone.eventually { phone.fileTasks.count == 1 }, "bob's goes")
    mayEnd.set()
    expect(await phone.finish())
    equal(phone.outbox, [])
  }

  await test("a photo that the phone still hands over goes on to another address, and is handed over once") {
    let phone = await phone()
    let pick = Slow(isReading: Flag(), mayEnd: Flag())
    await phone.run { try? await $0.add([pick]) }
    expect(await phone.eventually { pick.isReading.isSet })
    await phone.letGo()
    await phone.signIn("ann", at: "http://second.test")
    pick.mayEnd.set()
    expect(await phone.finish())
    expect(!pick.isReadAgain.isSet, "once")
    equal(phone.server.vaults["ann"]?[sha(still)], false)
  }

  await test("a photo that is dropped while the server takes it in is given up there") {
    let phone = Phone()
    phone.limits.atOnce = 1
    let (isAsking, mayAnswer) = (Flag(), Flag())
    phone.during = { request in
      guard request.httpMethod == "POST" else { return }
      isAsking.set()
      while !mayAnswer.isSet { try? await Task.sleep(nanoseconds: 100_000) }
    }
    phone.launch()
    await phone.signIn("ann")
    await phone.add(TestPick(("a.jpg", still)))
    expect(await phone.eventually { isAsking.isSet })
    await phone.run { await $0.stop() }
    equal(phone.server.uploads.count, 1)
    mayAnswer.set()
    expect(await phone.eventually { phone.server.uploads.isEmpty }, "given up")
  }

  await test("what a full server refused is no reason against what is picked later") {
    let phone = await phone()
    phone.server.isFull = true
    await phone.add(TestPick(("a.jpg", still)))
    expect(await phone.finish())
    phone.server.isFull = false
    await phone.add(TestPick(("b.jpg", clip)))
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?[sha(clip)], false)
  }

  await test("photos that the outbox has no room for don't say that the server is full") {
    let phone = Phone()
    phone.limits.outbox = 100
    phone.launch()
    await phone.signIn("ann")
    phone.server.isFull = true
    await phone.add(TestPick(("a.jpg", drawn(1, bytes: 100))), TestPick(("b.jpg", still)))
    expect(await phone.finish())
    equal(await phone.progress().failures.map(\.reason), [.room, .phone])
  }

  await test("a pick that brings no file leaves none, and can be tried again") {
    let phone = await phone()
    await phone.run { try? await $0.add([Nothing()]) }
    expect(await phone.finish())
    equal(await phone.progress().failures.map(\.reason), [.unread])
    equal(phone.outbox, [])
  }

  await test("a new pick begins a new count, in which what failed stays") {
    let phone = await phone()
    phone.server.refusals = [(409, #"{"code":"conflict","message":"No more"}"#)]
    await phone.add(TestPick(("a.jpg", still)), TestPick(("b.jpg", clip)))
    expect(await phone.finish())
    await phone.add(TestPick(("c.jpg", drawn(5))))
    equal(await phone.progress().total, 2)
    expect(await phone.finish())
    await phone.run { await $0.clearDone() }
    equal(await phone.progress().total, 1)
  }
}

func killTests() async {
  for hasEnded in [false, true] {
    await test("a kill at every step loses nothing and sends nothing twice\(hasEnded ? ", with a token that ended" : "")") {
      var step = 0
      var wasReached = true

      while wasReached {
        step += 1
        let phone = await phone()
        if hasEnded { phone.clock.move(by: 700) }
        phone.launch(killAt: step)
        await phone.add(live(phone))
        expect(await phone.finish(), "step \(step) came to an end")
        wasReached = phone.kills > 0

        // What iOS had not handed over when the app ended has to be picked again, and says so.
        let progress = await phone.progress()
        if progress.total == 0 || progress.failures.first?.reason == .gone {
          await phone.add(live(phone))
          expect(await phone.finish(), "step \(step) came to an end again")
        }

        equal(Set(phone.server.vaults["ann"]?.keys.map { $0 } ?? []), [sha(still), sha(clip)], "step \(step) vault")
        equal(phone.outbox, [], "step \(step) outbox")
        equal(phone.server.reused, 0, "step \(step) renewals")
        equal(phone.server.uploads.count, 0, "step \(step) unfinished")
      }
      expect(step > 15, "only \(step) steps")
    }
  }
}
