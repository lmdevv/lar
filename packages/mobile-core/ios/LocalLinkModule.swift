import Darwin
import ExpoModulesCore
import Foundation
import Network
import Security

private enum LocalLinkError: Error {
  case invalidKey
  case noLocalAddress
  case listenerUnavailable
  case listenerClosed
  case randomFailed(OSStatus)
}

/// Encrypted one-to-one local link between two Lar apps on one network.
///
/// Uses TLS 1.2 with a single pre-shared key (`TLS_ECDHE_PSK_WITH_CHACHA20_POLY1305_SHA256`,
/// `0xCCAC`) over TCP and frames each UTF-8 message with a 4-byte big-endian length prefix.
/// All mutable state lives on one serial queue; each `id` emits `"closed"` at most once.
public final class LocalLinkModule: Module {
  private static let maxMessage = 8 * 1024
  private static let keyByteCount = 32
  private static let identity = Data("lar-local-link".utf8)
  private static let maxPendingConnections = 4
  private static let pendingTimeoutSeconds: TimeInterval = 10
  private static let connectTimeoutSeconds: TimeInterval = 20
  private static let waitingRestartSeconds: TimeInterval = 1
  private static let flushCloseTimeoutSeconds: TimeInterval = 1

  private let queue = DispatchQueue(label: "lar.local-link")
  private var sessions: [String: Session] = [:]

  public func definition() -> ModuleDefinition {
    Name("LocalLink")

    Events("onEvent")

    Function("randomKey") { () throws -> String in
      var bytes = [UInt8](repeating: 0, count: Self.keyByteCount)
      let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
      guard status == errSecSuccess else {
        throw LocalLinkError.randomFailed(status)
      }
      return Data(bytes)
        .base64EncodedString()
        .replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
    }

    AsyncFunction("listen") { (id: String, key: String, promise: Promise) in
      self.queue.async {
        self.startListening(id: id, keyText: key, promise: promise)
      }
    }

    Function("connect") { (id: String, key: String, hosts: [String], port: Int) in
      self.queue.async {
        self.startConnecting(id: id, keyText: key, hosts: hosts, port: port)
      }
    }

    Function("send") { (id: String, text: String) in
      self.queue.async {
        self.sendMessage(id: id, text: text)
      }
    }

    Function("close") { (id: String) in
      self.queue.async {
        self.closeSession(id: id, emitClosed: true)
      }
    }

    OnDestroy {
      self.queue.async {
        let ids = Array(self.sessions.keys)
        for id in ids {
          self.closeSession(id: id, emitClosed: false)
        }
      }
    }
  }

  private final class PendingConnection {
    let connection: NWConnection
    var timeout: DispatchWorkItem?

    init(connection: NWConnection) {
      self.connection = connection
    }

    func cancel() {
      timeout?.cancel()
      timeout = nil
      connection.stateUpdateHandler = nil
      connection.cancel()
    }
  }

  private final class DialAttempt {
    let connection: NWConnection
    var restartWork: DispatchWorkItem?

    init(connection: NWConnection) {
      self.connection = connection
    }

    func cancel() {
      restartWork?.cancel()
      restartWork = nil
      connection.stateUpdateHandler = nil
      connection.cancel()
    }
  }

  private final class Session {
    let id: String
    var listener: NWListener?
    var listenPromise: Promise?
    var pending: [PendingConnection] = []
    var dialing: [DialAttempt] = []
    var connectDeadline: DispatchWorkItem?
    var active: NWConnection?
    var pendingSends = 0
    var closingAfterSend = false
    var flushDeadline: DispatchWorkItem?
    var closed = false

    init(id: String) {
      self.id = id
    }
  }

  private static func decodeKey(_ base64Url: String) -> Data? {
    guard !base64Url.isEmpty else { return nil }
    var base64 = base64Url
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    let remainder = base64.count % 4
    if remainder == 1 { return nil }
    if remainder > 0 {
      base64.append(String(repeating: "=", count: 4 - remainder))
    }
    guard let data = Data(base64Encoded: base64), data.count == Self.keyByteCount else {
      return nil
    }
    return data
  }

  private static func parameters(key: Data) -> NWParameters {
    let tls = NWProtocolTLS.Options()
    let options = tls.securityProtocolOptions
    let psk = key.withUnsafeBytes { DispatchData(bytes: $0) }
    let name = Self.identity.withUnsafeBytes { DispatchData(bytes: $0) }
    sec_protocol_options_add_pre_shared_key(
      options,
      psk as __DispatchData,
      name as __DispatchData
    )
    sec_protocol_options_set_min_tls_protocol_version(options, .TLSv12)
    sec_protocol_options_set_max_tls_protocol_version(options, .TLSv12)
    guard let suite = tls_ciphersuite_t(rawValue: 0xCCAC) else {
      preconditionFailure("ECDHE-PSK ChaCha20 ciphersuite unavailable")
    }
    sec_protocol_options_append_tls_ciphersuite(options, suite)
    let tcp = NWProtocolTCP.Options()
    tcp.noDelay = true
    tcp.enableKeepalive = true
    tcp.keepaliveIdle = 5
    tcp.keepaliveInterval = 2
    tcp.keepaliveCount = 5
    return NWParameters(tls: tls, tcp: tcp)
  }

  private static func localIPv4Hosts() -> [String] {
    var addresses: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&addresses) == 0, let first = addresses else { return [] }
    defer { freeifaddrs(first) }

    var hosts: [String] = []
    var cursor: UnsafeMutablePointer<ifaddrs>? = first
    while let entry = cursor {
      defer { cursor = entry.pointee.ifa_next }
      let flags = Int32(entry.pointee.ifa_flags)
      guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0 else { continue }
      guard let namePtr = entry.pointee.ifa_name else { continue }
      let name = String(cString: namePtr)
      guard name.hasPrefix("en") else { continue }
      guard let sa = entry.pointee.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET) else {
        continue
      }
      var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
      var sinAddr = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) {
        $0.pointee.sin_addr
      }
      guard inet_ntop(AF_INET, &sinAddr, &buffer, socklen_t(INET_ADDRSTRLEN)) != nil else {
        continue
      }
      let ip = String(cString: buffer)
      if !hosts.contains(ip) {
        hosts.append(ip)
      }
    }
    return hosts
  }

  private func emit(id: String, kind: String, text: String? = nil) {
    var payload: [String: Any] = ["id": id, "kind": kind]
    if let text {
      payload["text"] = text
    }
    sendEvent("onEvent", payload)
  }

  private func startListening(id: String, keyText: String, promise: Promise) {
    if sessions[id] != nil {
      closeSession(id: id, emitClosed: true)
    }

    guard let keyData = Self.decodeKey(keyText) else {
      promise.reject(LocalLinkError.invalidKey)
      emit(id: id, kind: "closed")
      return
    }

    let hosts = Self.localIPv4Hosts()
    guard !hosts.isEmpty else {
      promise.reject(LocalLinkError.noLocalAddress)
      emit(id: id, kind: "closed")
      return
    }

    let listener: NWListener
    do {
      listener = try NWListener(using: Self.parameters(key: keyData), on: .any)
    } catch {
      promise.reject(error)
      emit(id: id, kind: "closed")
      return
    }

    let session = Session(id: id)
    session.listener = listener
    session.listenPromise = promise
    sessions[id] = session

    listener.stateUpdateHandler = { [weak self, weak session] state in
      guard let self, let session, !session.closed else { return }
      switch state {
      case .ready:
        guard let pendingPromise = session.listenPromise else { return }
        session.listenPromise = nil
        guard let port = listener.port?.rawValue else {
          pendingPromise.reject(LocalLinkError.listenerUnavailable)
          self.closeSession(id: session.id, emitClosed: true)
          return
        }
        pendingPromise.resolve(["port": Int(port), "hosts": hosts])
      case .failed(let error):
        if let pendingPromise = session.listenPromise {
          session.listenPromise = nil
          pendingPromise.reject(error)
        }
        self.closeSession(id: session.id, emitClosed: true)
      case .cancelled:
        if let pendingPromise = session.listenPromise {
          session.listenPromise = nil
          pendingPromise.reject(LocalLinkError.listenerClosed)
        }
        self.closeSession(id: session.id, emitClosed: true)
      default:
        break
      }
    }

    listener.newConnectionHandler = { [weak self, weak session] connection in
      guard let self, let session else {
        connection.cancel()
        return
      }
      self.handleIncoming(connection: connection, session: session)
    }

    listener.start(queue: queue)
  }

  private func handleIncoming(connection: NWConnection, session: Session) {
    guard !session.closed, session.active == nil else {
      connection.cancel()
      return
    }
    guard session.pending.count < Self.maxPendingConnections else {
      connection.cancel()
      return
    }

    let entry = PendingConnection(connection: connection)
    session.pending.append(entry)

    let timeout = DispatchWorkItem { [weak session, weak entry] in
      guard let session, let entry, !session.closed else { return }
      if let index = session.pending.firstIndex(where: { $0 === entry }) {
        session.pending.remove(at: index)
        entry.cancel()
      }
    }
    entry.timeout = timeout
    queue.asyncAfter(deadline: .now() + Self.pendingTimeoutSeconds, execute: timeout)

    connection.stateUpdateHandler = { [weak self, weak session, weak entry] state in
      guard let self, let session, let entry else { return }
      switch state {
      case .ready:
        entry.timeout?.cancel()
        entry.timeout = nil
        guard !session.closed, session.active == nil else {
          entry.cancel()
          return
        }
        session.pending.removeAll { $0 === entry }
        self.stopListener(session: session)
        for other in session.pending {
          other.cancel()
        }
        session.pending.removeAll()
        self.activate(connection: connection, session: session)
      case .failed, .cancelled:
        if let index = session.pending.firstIndex(where: { $0 === entry }) {
          session.pending.remove(at: index)
        }
        entry.cancel()
      default:
        break
      }
    }

    connection.start(queue: queue)
  }

  private func startConnecting(id: String, keyText: String, hosts: [String], port: Int) {
    if sessions[id] != nil {
      closeSession(id: id, emitClosed: true)
    }

    guard
      let keyData = Self.decodeKey(keyText),
      !hosts.isEmpty,
      port >= 1,
      port <= 65535,
      let nwPort = NWEndpoint.Port(rawValue: UInt16(port))
    else {
      emit(id: id, kind: "closed")
      return
    }

    let session = Session(id: id)
    sessions[id] = session

    let deadline = DispatchWorkItem { [weak self, weak session] in
      guard let self, let session, !session.closed, session.active == nil else { return }
      self.closeSession(id: session.id, emitClosed: true)
    }
    session.connectDeadline = deadline
    queue.asyncAfter(deadline: .now() + Self.connectTimeoutSeconds, execute: deadline)

    for host in hosts {
      let connection = NWConnection(
        host: NWEndpoint.Host(host),
        port: nwPort,
        using: Self.parameters(key: keyData)
      )
      let attempt = DialAttempt(connection: connection)
      session.dialing.append(attempt)

      connection.stateUpdateHandler = { [weak self, weak session, weak attempt] state in
        guard let self, let session, let attempt else { return }
        switch state {
        case .ready:
          attempt.restartWork?.cancel()
          attempt.restartWork = nil
          guard !session.closed, session.active == nil else {
            attempt.cancel()
            return
          }
          session.connectDeadline?.cancel()
          session.connectDeadline = nil
          session.dialing.removeAll { $0 === attempt }
          for other in session.dialing {
            other.cancel()
          }
          session.dialing.removeAll()
          self.activate(connection: connection, session: session)
        case .waiting(let error):
          guard !session.closed, session.active == nil else { return }
          attempt.restartWork?.cancel()
          if case .posix(.ECONNREFUSED) = error {
            // The TV is there and no longer listens on this code's port, so waiting can't help.
            self.dropDial(attempt, session: session)
            return
          }
          let restart = DispatchWorkItem { [weak session, weak attempt] in
            guard
              let session,
              let attempt,
              !session.closed,
              session.active == nil,
              session.dialing.contains(where: { $0 === attempt })
            else { return }
            attempt.connection.restart()
          }
          attempt.restartWork = restart
          self.queue.asyncAfter(deadline: .now() + Self.waitingRestartSeconds, execute: restart)
        case .failed, .cancelled:
          self.dropDial(attempt, session: session)
        default:
          break
        }
      }

      connection.start(queue: queue)
    }
  }

  /// Gives up on one address, and on the link once no address is left to try.
  private func dropDial(_ attempt: DialAttempt, session: Session) {
    session.dialing.removeAll { $0 === attempt }
    attempt.cancel()
    if !session.closed, session.active == nil, session.dialing.isEmpty {
      closeSession(id: session.id, emitClosed: true)
    }
  }

  private func stopListener(session: Session) {
    guard let listener = session.listener else { return }
    session.listener = nil
    listener.stateUpdateHandler = nil
    listener.newConnectionHandler = nil
    listener.cancel()
  }

  private func activate(connection: NWConnection, session: Session) {
    session.active = connection
    connection.stateUpdateHandler = { [weak self, weak session] state in
      guard let self, let session, !session.closed else { return }
      switch state {
      case .failed, .cancelled:
        self.closeSession(id: session.id, emitClosed: true)
      default:
        break
      }
    }
    emit(id: session.id, kind: "open")
    receiveNext(on: connection, session: session)
  }

  private func sendMessage(id: String, text: String) {
    guard let session = sessions[id], !session.closed, let connection = session.active else {
      return
    }
    let body = Data(text.utf8)
    guard !body.isEmpty, body.count <= Self.maxMessage else {
      closeSession(id: id, emitClosed: true)
      return
    }
    var frame = withUnsafeBytes(of: UInt32(body.count).bigEndian) { Data($0) }
    frame.append(body)
    session.pendingSends += 1
    connection.send(
      content: frame,
      completion: .contentProcessed { [weak self, session, weak connection] error in
        guard let self else { return }
        session.pendingSends = max(0, session.pendingSends - 1)
        if session.closingAfterSend {
          if error != nil || session.pendingSends == 0 {
            session.flushDeadline?.cancel()
            session.flushDeadline = nil
            connection?.stateUpdateHandler = nil
            connection?.cancel()
          }
          return
        }
        if error != nil, !session.closed {
          self.closeSession(id: session.id, emitClosed: true)
        }
      }
    )
  }

  private func receiveNext(on connection: NWConnection, session: Session) {
    connection.receive(minimumIncompleteLength: 4, maximumLength: 4) {
      [weak self, weak session] head, _, _, error in
      guard let self, let session, !session.closed, session.active === connection else { return }
      guard error == nil, let head, head.count == 4 else {
        self.closeSession(id: session.id, emitClosed: true)
        return
      }
      let size = head.reduce(0) { ($0 << 8) | Int($1) }
      guard size > 0, size <= Self.maxMessage else {
        self.closeSession(id: session.id, emitClosed: true)
        return
      }
      connection.receive(minimumIncompleteLength: size, maximumLength: size) {
        [weak self, weak session] body, _, _, bodyError in
        guard let self, let session, !session.closed, session.active === connection else { return }
        guard
          bodyError == nil,
          let body,
          body.count == size,
          let text = String(data: body, encoding: .utf8)
        else {
          self.closeSession(id: session.id, emitClosed: true)
          return
        }
        self.emit(id: session.id, kind: "message", text: text)
        self.receiveNext(on: connection, session: session)
      }
    }
  }

  private func closeSession(id: String, emitClosed: Bool) {
    guard let session = sessions.removeValue(forKey: id) else { return }
    guard !session.closed else { return }
    session.closed = true

    if let promise = session.listenPromise {
      session.listenPromise = nil
      promise.reject(LocalLinkError.listenerClosed)
    }

    stopListener(session: session)

    for entry in session.pending {
      entry.cancel()
    }
    session.pending.removeAll()

    session.connectDeadline?.cancel()
    session.connectDeadline = nil
    for attempt in session.dialing {
      attempt.cancel()
    }
    session.dialing.removeAll()

    if let active = session.active {
      session.active = nil
      active.stateUpdateHandler = nil
      if emitClosed && session.pendingSends > 0 {
        // Let the final framed message ("approved" or "unreachable") flush before cancelling.
        session.closingAfterSend = true
        let flushTimeout = DispatchWorkItem { [weak active] in
          active?.cancel()
        }
        session.flushDeadline = flushTimeout
        queue.asyncAfter(
          deadline: .now() + Self.flushCloseTimeoutSeconds,
          execute: flushTimeout
        )
      } else {
        active.cancel()
      }
    }

    if emitClosed {
      emit(id: id, kind: "closed")
    }
  }
}
