import Foundation

private let owner = Owner(core: "http://lar.test/convex", userId: "ann")

/// Hears each answer, also one that was there already when it was called off.
private struct Late: Line {
  let phone: Phone

  func send(_ request: URLRequest) async -> Reply {
    let reply = phone.server.answer(request, to: phone.life)
    await phone.during(request)
    return reply
  }
}

private enum Next: CaseIterable {
  case nobody, waits, bob

  /// Ends Ann's session in `keeper`, and gives the next one's tokens.
  func comes(to keeper: SessionKeeper, on phone: Phone) async throws -> Tokens? {
    switch self {
    case .nobody: try await keeper.forget()
    case .waits: try await keeper.letGo()
    case .bob:
      let tokens = phone.server.signIn("bob")
      try await keeper.save(tokens, server: phone.server.address, convexUrl: owner.core)
      return tokens
    }
    return nil
  }
}

func keeperTests() async {
  await test("the app and the sender renew at once, and the server is asked once") {
    let phone = Phone()
    phone.during = { _ in try? await Task.sleep(nanoseconds: 2_000_000) }
    phone.launch()
    let held = await phone.signIn("ann")
    phone.clock.move(by: 700)
    let keeper = phone.keeper!

    async let app = keeper.renew(held)
    async let sender = keeper.pass(for: owner, goodFor: 300)
    async let again = keeper.renew(held)
    async let refused = keeper.pass(for: owner, refused: held.token)
    let (a, b, c, d) = await (app, sender, again, refused)

    guard case .renewed(let tokens) = a else { return expect(false, "\(a)") }
    equal(c, a)
    let ends = Claims(tokens.token)!.ends!
    equal(b, .token(tokens.token, ends: ends, at: phone.server.address))
    equal(d, .token(tokens.token, ends: ends, at: phone.server.address))
    equal(phone.server.log.filter { $0.contains("action") }.count, 1, "renewals")
    equal(phone.server.reused, 0)
  }

  await test("one who still holds older tokens gets the newer ones, and nothing is asked") {
    let phone = Phone()
    phone.launch()
    let held = await phone.signIn("ann")
    phone.clock.move(by: 700)
    let keeper = phone.keeper!
    let first = await keeper.renew(held)
    let asked = phone.server.log.count

    equal(await keeper.renew(held), first)
    phone.launch()
    equal(await phone.keeper.renew(held), first, "after a new launch;")
    equal(phone.server.log.count, asked)
  }

  await test("any order of renewals by both never uses a token twice") {
    for seed in 1...100 as ClosedRange<UInt64> {
      var random = Seeded(seed)
      let phone = Phone()
      phone.during = { _ in await Task.yield() }
      phone.launch()
      let start = await phone.signIn("ann")
      let keeper = phone.keeper!
      let held = Box<Tokens>()
      held.value = start

      await withTaskGroup(of: Void.self) { group in
        for _ in 0..<12 {
          let (isApp, wait) = (Bool.random(using: &random), Double.random(in: 0..<400, using: &random))
          group.addTask {
            phone.clock.move(by: wait)
            if isApp {
              if case .renewed(let tokens) = await keeper.renew(held.value!) { held.value = tokens }
            } else {
              _ = await keeper.pass(for: owner, goodFor: 300)
            }
          }
        }
      }
      equal(phone.server.reused, 0, "seed \(seed)")
      expect(await keeper.pass(for: owner, goodFor: 0) != .nobody, "seed \(seed) is signed in")
    }
  }

  await test("a refusal ends the session for both, and is written down") {
    let phone = Phone()
    phone.launch()
    let held = await phone.signIn("ann")
    phone.server.refresh = [:]
    phone.clock.move(by: 700)
    equal(await phone.keeper.renew(held), .refused)
    equal(await phone.keeper.pass(for: owner, goodFor: 0), .nobody)
    phone.launch()
    equal(await phone.keeper.pass(for: owner, goodFor: 0), .nobody, "after a new launch;")
    equal(try await phone.keeper.tokens(at: phone.server.address), nil, "what the app opens with;")
    equal(try await phone.keeper.record()?.owner, owner, "whose photos wait;")
  }

  await test("the app opens with the session of its own server alone") {
    let phone = Phone()
    phone.launch()
    let held = await phone.signIn("ann")
    equal(try await phone.keeper.tokens(at: phone.server.address), held)
    equal(try await phone.keeper.tokens(at: "HTTP://LAR.test/"), held, "the same address;")
    equal(try await phone.keeper.tokens(at: "http://other.test"), nil)
  }

  await test("an answer that says nothing of the session does not end it") {
    for reply in [Reply.none, Reply(status: 502), Reply(status: 200, body: Data("<html>".utf8)), Reply(status: 404)] {
      expect(Renewal(reply) != .refused, "\(reply)")
    }
    let failed = #"{"status":"error","errorMessage":"x","errorData":{"code":"#
    equal(Renewal(Reply(status: 560, body: Data("\(failed)\"expired\"}}".utf8))), .refused)
    equal(Renewal(Reply(status: 560, body: Data("\(failed)\"rate_limited\"}}".utf8))), .unreached)
    equal(Renewal(Reply(status: 200, body: Data(#"{"status":"success","value":{"tokens":null}}"#.utf8))), .refused)
    equal(Renewal(Reply(status: 200, body: Data(#"{"status":"success","value":{}}"#.utf8))) == .refused, false)
  }

  await test("a renewal that ends after a sign-out brings nobody back") {
    for next in Next.allCases {
      let phone = Phone()
      let (isAsking, mayAnswer) = (Flag(), Flag())
      phone.during = { _ in
        isAsking.set()
        while !mayAnswer.isSet { try? await Task.sleep(nanoseconds: 100_000) }
      }
      phone.launch()
      let held = await phone.signIn("ann")
      phone.clock.move(by: 700)
      let keeper = SessionKeeper(vault: phone.vault, line: Late(phone: phone), now: { phone.clock.now })
      async let renewal = keeper.renew(held)
      expect(await phone.eventually { isAsking.isSet })

      let bob = try await next.comes(to: keeper, on: phone)
      mayAnswer.set()

      equal(await renewal, .refused)
      equal(try await keeper.record()?.tokens, bob)
      equal(await keeper.pass(for: owner, goodFor: 0), .nobody)
    }
  }

  await test("a renewal is called off when its session is left") {
    for next in Next.allCases {
      let phone = Phone()
      let (isAsking, mayAnswer) = (Flag(), Flag())
      phone.during = { _ in
        isAsking.set()
        while !mayAnswer.isSet { try? await Task.sleep(nanoseconds: 100_000) }
      }
      phone.launch()
      let held = await phone.signIn("ann")
      phone.clock.move(by: 700)
      let keeper = phone.keeper!
      async let renewal = keeper.renew(held)
      expect(await phone.eventually { isAsking.isSet })

      _ = try await next.comes(to: keeper, on: phone)
      equal(phone.server.calledOff.map { $0.url?.path }, ["/convex/api/action"], "\(next)")
      mayAnswer.set()
      equal(await renewal, .refused)
    }
  }

  await test("renewed tokens that the keychain refuses count, and are kept as soon as it takes them") {
    let phone = Phone()
    phone.launch()
    let held = await phone.signIn("ann")
    phone.clock.move(by: 700)
    phone.vault.refusesWrites = true
    guard case .renewed(let tokens) = await phone.keeper.renew(held) else { return expect(false, "not renewed") }
    equal(try await phone.keeper.record()?.tokens, tokens)
    phone.vault.refusesWrites = false
    _ = try await phone.keeper.record()
    equal(try phone.vault.read()?.tokens, tokens)
  }

  await test("renewed tokens count also when the keychain can't be read by then") {
    let phone = Phone()
    phone.during = { _ in phone.vault.isLocked = true }
    phone.launch()
    let held = await phone.signIn("ann")
    phone.clock.move(by: 700)
    guard case .renewed(let tokens) = await phone.keeper.renew(held) else { return expect(false, "not renewed") }
    guard case .token(tokens.token, _, _) = await phone.keeper.pass(for: owner, goodFor: 0) else { return expect(false, "no pass") }
    phone.vault.isLocked = false
    _ = try await phone.keeper.record()
    equal(try phone.vault.read()?.tokens, tokens)
  }

  await test("a token that ends before a task may begin is renewed first") {
    let phone = Phone()
    phone.launch()
    let held = await phone.signIn("ann")
    for (wait, isRenewed) in [(299, false), (2, true)] as [(TimeInterval, Bool)] {
      phone.clock.move(by: wait)
      guard case .token(let token, _, _) = await phone.keeper.pass(for: owner, goodFor: 300) else { return expect(false, "no pass") }
      equal(token != held.token, isRenewed, "after \(wait) s more; renewed")
    }

    // One that never lives as long as that is good for half its life.
    phone.server.tokenLife = 100
    await phone.signIn("ann")
    let renewals = { phone.server.log.filter { $0.contains("action") }.count }
    let before = renewals()
    phone.clock.move(by: 49)
    _ = await phone.keeper.pass(for: owner, goodFor: 300)
    equal(renewals(), before)
    phone.clock.move(by: 2)
    _ = await phone.keeper.pass(for: owner, goodFor: 300)
    equal(renewals(), before + 1)
  }

  await test("a session that was let go of remembers whose it was, and opens nothing") {
    let phone = Phone()
    phone.launch()
    await phone.signIn("ann")
    try await phone.keeper.letGo()
    equal(try await phone.keeper.record()?.owner, owner)
    equal(await phone.keeper.pass(for: owner, goodFor: 0), .nobody)
  }

  await test("a session that is gone is refused, and one that can't be read is not") {
    let phone = Phone()
    phone.launch()
    let held = await phone.signIn("ann")
    phone.vault.isLocked = true
    equal(await phone.keeper.renew(held), .unreached)
    phone.vault.isLocked = false
    try await phone.keeper.forget()
    equal(await phone.keeper.renew(held), .refused)
    equal(phone.server.log.filter { $0.contains("action") }.count, 0, "renewals")
  }
}
