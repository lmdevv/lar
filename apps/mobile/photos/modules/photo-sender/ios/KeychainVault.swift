import Foundation
import Security

/// The session in the app's keychain, readable while the phone is locked once it was unlocked after a
/// start, and never restored to another phone.
final class KeychainVault: SessionVault, @unchecked Sendable {
  struct Refused: Error { let status: OSStatus }

  private let lock = NSLock()
  private var group: String?

  /// Names the access group that a new session goes into. Without one iOS takes the first that the app
  /// has, which could be the one it shares with other apps.
  func use(group: String?) { lock.withLock { self.group = group } }

  func read() throws -> SessionRecord? {
    var query = item
    query[kSecReturnData] = true
    query[kSecMatchLimit] = kSecMatchLimitOne

    var found: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &found)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = found as? Data else { throw Refused(status: status) }

    // One of another release that this one can't read is no session.
    return try? JSONDecoder().decode(SessionRecord.self, from: data)
  }

  func write(_ record: SessionRecord) throws {
    let value: [CFString: Any] = [
      kSecValueData: try JSONEncoder().encode(record),
      kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    var status = SecItemUpdate(item as CFDictionary, value as CFDictionary)

    if status == errSecItemNotFound {
      var new = item.merging(value) { $1 }
      if let group = lock.withLock({ group }) { new[kSecAttrAccessGroup] = group }
      status = SecItemAdd(new as CFDictionary, nil)
    }

    guard status == errSecSuccess else { throw Refused(status: status) }
  }

  func clear() throws {
    let status = SecItemDelete(item as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { throw Refused(status: status) }
  }

  private var item: [CFString: Any] {
    [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: "dev.lmdevv.lar.photos.session",
      kSecAttrAccount: "session",
    ]
  }
}
