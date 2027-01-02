import Foundation

/// Why a file is not in the vault. The app has the words for each (`upload-trouble.ts` in
/// `photos-core`), and the test reads the same table of rules there and here.
enum Reason: String, Codable, CaseIterable {
  /// The file is not there any more, as when iOS ended the app before it was read.
  case gone
  /// The phone did not hand the file over, as when it is in iCloud and there is no network.
  case unread
  case empty
  /// Lar takes no file of this kind.
  case kind
  /// The phone has no room for a copy to send.
  case phone
  /// The server doesn't take the sign-in.
  case signIn
  case forbidden
  /// What arrived was not the file, twice.
  case broken
  /// The server's disk has no room for a file as large.
  case room
  /// The file is refused for a reason the server gives, such as the limit on the person's photos.
  case refused
  /// Something in front of the server, such as a reverse proxy, takes no request as large.
  case large
  /// Nothing takes photo uploads at the server's address.
  case address
  /// The server is in trouble.
  case server
}

/// Which files that wait would only meet the same trouble.
enum Meets: String {
  case none, larger, all
}

/// Why a file failed, with the server's own sentence where it gave one.
struct Trouble: Codable, Equatable {
  let reason: Reason
  var message: String?

  init(_ reason: Reason, _ message: String? = nil) {
    self.reason = reason
    self.message = message
  }

  /// Whether the same file may go through when it is tried again.
  var again: Bool { reason.again }
}

extension Reason {
  var again: Bool {
    switch self {
    case .gone, .empty, .kind, .forbidden: return false
    case .unread, .phone, .signIn, .broken, .room, .refused, .large, .address, .server: return true
    }
  }

  var meets: Meets {
    switch self {
    case .gone, .unread, .empty, .kind, .phone, .broken, .refused: return .none
    case .room, .large: return .larger
    case .signIn, .forbidden, .address, .server: return .all
    }
  }
}
