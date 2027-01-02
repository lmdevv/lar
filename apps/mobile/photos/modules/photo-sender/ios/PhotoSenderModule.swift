import ExpoModulesCore

/// What the app's JavaScript asks of the sender and of the session (`src/upload/phone.ts`). The sender
/// decides and sends by itself; nothing here has to be called for it to go on.
public final class PhotoSenderModule: Module {
  public func definition() -> ModuleDefinition {
    Name("PhotoSender")
    Events("onProgress")

    OnStartObserving("onProgress") { [weak self] in
      Phone.shared.telling.listen { [weak self] told in
        guard let fields = try? PhotoSenderModule.fields(told) else { return }
        self?.sendEvent("onProgress", fields)
      }
    }

    OnStopObserving("onProgress") { Phone.shared.telling.listen(nil) }

    // MARK: the session

    AsyncFunction("readSession") { (server: String) async throws -> String? in
      try await Phone.shared.keeper.tokens(at: server).map(PhotoSenderModule.text)
    }

    AsyncFunction("saveSession") { (server: String, convexUrl: String, session: String, group: String?) async throws in
      Phone.shared.vault.use(group: group)
      try await Phone.shared.station.signIn(
        try PhotoSenderModule.tokens(session), server: server, convexUrl: convexUrl)
    }

    AsyncFunction("renewSession") { (held: String) async throws -> [String: String] in
      switch await Phone.shared.keeper.renew(try PhotoSenderModule.tokens(held)) {
      case .renewed(let tokens): return ["kind": "renewed", "session": try PhotoSenderModule.text(tokens)]
      case .refused: return ["kind": "refused"]
      case .unreached: return ["kind": "unreached"]
      case .failed(let message): return ["kind": "failed", "message": message]
      }
    }

    AsyncFunction("letGoOfSession") { () async throws in try await Phone.shared.station.letGo() }

    AsyncFunction("forget") { () async throws in try await Phone.shared.station.forget() }

    // MARK: the photos

    AsyncFunction("pick") { () async throws -> Bool in
      try await Phone.shared.station.sender().add {
        try await Picker.pick { self.appContext?.utilities?.currentViewController() }
      }
    }

    AsyncFunction("progress") { () async throws -> [String: Any] in
      try PhotoSenderModule.fields(await (try Phone.shared.station.sender()).told())
    }

    AsyncFunction("tryAgain") { () async throws in await (try Phone.shared.station.sender()).tryAgain() }
    AsyncFunction("drop") { (photos: [String]) async throws in await (try Phone.shared.station.sender()).drop(Set(photos)) }
    AsyncFunction("stop") { () async throws in await (try Phone.shared.station.sender()).stop() }
    AsyncFunction("clearDone") { () async throws in await (try Phone.shared.station.sender()).clearDone() }
    AsyncFunction("clear") { () async throws in await (try Phone.shared.station.sender()).clear() }
  }

  private static func tokens(_ session: String) throws -> Tokens {
    try JSONDecoder().decode(Tokens.self, from: Data(session.utf8))
  }

  private static func text(_ tokens: Tokens) throws -> String {
    String(decoding: try JSONEncoder().encode(tokens), as: UTF8.self)
  }

  private static func fields(_ told: Told) throws -> [String: Any] {
    try JSONSerialization.jsonObject(with: JSONEncoder().encode(told)) as? [String: Any] ?? [:]
  }
}
