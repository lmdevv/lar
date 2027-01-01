import Foundation
import SQLite3

/// A phone on which Ann picked three photos, and the app was ended while iOS had one of them.
private func phone() async -> Phone {
  let phone = Phone()
  phone.limits.withSystem = 1
  phone.launch()
  await phone.signIn("ann")
  await phone.add(TestPick(("a.jpg", drawn(1))), TestPick(("b.jpg", drawn(2))), TestPick(("c.jpg", drawn(3))))
  await phone.settle()
  phone.launch()
  return phone
}

/// Hands over a file that can't be read later.
private struct Unreadable: Pick {
  let name = "a.jpg"

  func read(into folder: URL) async throws {
    let file = folder.appendingPathComponent(name)
    try drawn(1).write(to: file)
    chmod(file.path, 0)
  }
}

private let all = Set([drawn(1), drawn(2), drawn(3)].map(sha))

/// Runs `sql` beside the app.
private func run(_ sql: String, in phone: Phone) -> OpaquePointer? {
  var database: OpaquePointer?
  sqlite3_open(phone.disk.appendingPathComponent("queue.sqlite").path, &database)
  equal(sqlite3_exec(database, sql, nil, nil, nil), SQLITE_OK, sql)
  return database
}

/// Writes over one page of the queue: 2 has the files, and 3 their IDs.
private func damage(page: UInt64, of phone: Phone) throws {
  let file = try FileHandle(forWritingTo: phone.disk.appendingPathComponent("queue.sqlite"))
  try file.seek(toOffset: (page - 1) * 4096)
  try file.write(contentsOf: Data(repeating: 0xA5, count: 4096))
  try file.close()
}

func queueTests() async {
  await test("a queue that can't be read for now costs no copy") {
    let phone = await phone()
    let copies = phone.outbox
    let other = run("BEGIN EXCLUSIVE", in: phone)
    await phone.settle()
    equal(phone.outbox, copies)

    sqlite3_close(other)
    await phone.run { await $0.resume() }
    expect(await phone.finish())
    equal(Set(phone.server.vaults["ann"]?.keys.map { $0 } ?? []), all)
    equal(await phone.progress().failed, 0)
  }

  for page in [2, 3] as [UInt64] {
    await test("a queue that is damaged inside is begun anew from the copies, page \(page)") {
      let phone = await phone()
      try damage(page: page, of: phone)
      phone.launch()
      expect(await phone.finish())
      equal(Set(phone.server.vaults["ann"]?.keys.map { $0 } ?? []), all)
      equal(await phone.progress().failed, 0)
      equal(phone.outbox, [])

      phone.launch()
      let progress = await phone.progress()
      equal(progress.uploaded + progress.had, 3, "after another launch;")
    }
  }

  await test("a file that another release wrote down is sent from its copy") {
    let phone = await phone()
    sqlite3_close(run("UPDATE item SET body = CAST('{\"new\":1}' AS BLOB) WHERE place = 2", in: phone))
    phone.launch()
    expect(await phone.finish())
    equal(Set(phone.server.vaults["ann"]?.keys.map { $0 } ?? []), all)
    equal(phone.outbox, [])
  }

  await test("a live photo of which one file is not written down is sent whole") {
    // How often the server is asked to take a file: each once, and the one again that iOS has already.
    for (lost, starts) in [("place = 1", 3), ("place > 1", 2)] {
      let phone = Phone()
      phone.limits.withSystem = 1
      phone.launch()
      await phone.signIn("ann")
      await phone.add(TestPick(("IMG_1.HEIC", drawn(1)), ("IMG_1.MOV", drawn(2))))
      await phone.settle()
      sqlite3_close(run("UPDATE item SET body = CAST('{\"new\":1}' AS BLOB) WHERE \(lost)", in: phone))
      phone.launch()
      expect(await phone.finish())
      equal(Set(phone.server.vaults["ann"]?.keys.map { $0 } ?? []), Set([drawn(1), drawn(2)].map(sha)), lost)
      let progress = await phone.progress()
      equal([progress.total, progress.failed], [1, 0], lost)
      equal(phone.server.log.filter { $0.hasPrefix("POST /api") }.count, starts, lost)
      equal(phone.outbox, [], lost)
    }
  }

  await test("a copy that waits to be hashed is taken once when another is not written down") {
    let phone = await phone()
    let unhashed = "json_remove(json_set(CAST(body AS TEXT), '$.stage', json('{\"reading\":{}}')), '$.kept')"
    sqlite3_close(run("UPDATE item SET body = CAST(\(unhashed) AS BLOB) WHERE place = 3", in: phone))
    sqlite3_close(run("UPDATE item SET body = CAST('{\"new\":1}' AS BLOB) WHERE place = 2", in: phone))
    phone.launch()
    expect(await phone.finish())
    equal(Set(phone.server.vaults["ann"]?.keys.map { $0 } ?? []), all)
    let progress = await phone.progress()
    equal([progress.total, progress.failed], [3, 0])
  }

  await test("a copy that is gone by the time it is read has to be picked again") {
    let phone = Phone()
    phone.launch()
    await phone.signIn("ann")
    await phone.run { try? await $0.add([Unreadable()]) }
    expect(await phone.finish())
    for name in phone.outbox where name.hasSuffix("jpg") { chmod("\(phone.disk.path)/outbox/\(name)", 0o600) }
    phone.launch()
    equal(await phone.progress().failed, 1)
    for name in phone.outbox { try? FileManager.default.removeItem(atPath: "\(phone.disk.path)/outbox/\(name)") }
    await phone.run { await $0.tryAgain() }
    expect(await phone.finish())
    equal(await phone.progress().failures.map(\.reason), [.gone])
    equal(phone.outbox, [])
  }

  await test("a copy says when its photo was last changed, and a live photo's still comes before its clip") {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let outbox = try Outbox(at: folder)
    let changed = Date(timeIntervalSince1970: 1_000_000_000)

    // By its letters alone each clip would come first.
    for (still, clip) in [("live.png", "live.mov"), ("b.HEIC", "A.MP4")] {
      let part = try outbox.begin("p")
      for name in [still, clip] {
        let file = part.appendingPathComponent(name)
        try drawn(1).write(to: file)
        try FileManager.default.setAttributes([.modificationDate: changed], ofItemAtPath: file.path)
      }
      try outbox.keep("p")
      let files = try outbox.files(of: "p", besides: [])
      equal(files.map(\.name), [still, clip])
      equal(files.map(\.modifiedAt), [1_000_000_000_000, 1_000_000_000_000])
    }
  }

  await test("parts of one file that are made at once leave each other alone") {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let outbox = try Outbox(at: folder)
    try drawn(1).write(to: try outbox.begin("p").appendingPathComponent("a.jpg"))
    try outbox.keep("p")
    let kept = try outbox.files(of: "p", besides: [])[0]

    let (one, other) = (try outbox.rest(of: kept, from: 40), try outbox.rest(of: kept, from: 40))
    outbox.drop(rest: one)
    equal(try? Data(contentsOf: other), drawn(1).dropFirst(40))
    outbox.drop(rest: try outbox.rest(of: kept, from: 0))
    equal(try? Data(contentsOf: folder.appendingPathComponent(kept.path)), drawn(1))
  }

  await test("a part that was being made when the app ended goes") {
    let phone = Phone()
    phone.launch()
    await phone.signIn("ann")
    await phone.add(TestPick(("a.jpg", drawn(1))))
    await phone.settle()
    let copy = phone.outbox.first { $0.hasSuffix(".jpg") }!
    await phone.work(on: phone.fileTasks[0], .cut)
    phone.launch { try! Data([1]).write(to: $0.appendingPathComponent("outbox/\(copy).lar-from-old")) }
    await phone.run { await $0.resume() }
    await phone.settle()
    expect(!phone.outbox.contains { $0.hasSuffix("old") }, "\(phone.outbox)")
    expect(await phone.finish())
  }

  await test("a copy that can't be read stays, and is tried again") {
    let phone = Phone()
    phone.launch()
    await phone.signIn("ann")
    await phone.run { try? await $0.add([Unreadable()]) }
    expect(await phone.finish())
    equal(await phone.progress().failures.map(\.reason), [.unread])
    for name in phone.outbox where name.hasSuffix("jpg") { chmod("\(phone.disk.path)/outbox/\(name)", 0o600) }
    await phone.run { await $0.tryAgain() }
    expect(await phone.finish())
    equal(phone.server.vaults["ann"]?.count, 1)
  }

  await test("nothing is picked while nothing can be read, and it says so") {
    let phone = await phone()
    let other = run("BEGIN EXCLUSIVE", in: phone)
    let isRefused = Flag()
    await phone.run { do { try await $0.add([Unreadable()]) } catch { isRefused.set() } }
    expect(isRefused.isSet)
    sqlite3_close(other)
  }

  await test("a sign-out while the queue can't be read leaves nothing, and nothing comes back") {
    let phone = await phone()
    let other = run("BEGIN EXCLUSIVE", in: phone)
    let station = phone.station!
    await phone.run { _ in try? await station.forget() }
    equal(phone.outbox, [])
    equal(phone.fileTasks, [])
    // Also when the same person is back before it can be read.
    await phone.signIn("ann")
    sqlite3_close(other)
    await phone.run { await $0.resume() }
    equal(await phone.progress().total, 0)
  }

  await test("copies whose queue is lost are never sent as another person") {
    let phone = await phone()
    try damage(page: 2, of: phone)
    let keeper = phone.keeper!
    try await keeper.save(phone.server.signIn("bob"), server: phone.server.address, convexUrl: "x")
    phone.launch()
    expect(await phone.finish())
    equal(phone.outbox, [])
    equal(phone.server.vaults["bob"]?.count ?? 0, 0, "bob has")
  }
}
