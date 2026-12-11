import Foundation
import OSLog
import Security

struct SavedSignIn: Codable {
  let serverAddress: String
  let identity: String
  let refreshToken: String

  static func canSave(for url: URL) -> Bool {
    if url.scheme == "https" { return true }
    return url.scheme == "http" && ["localhost", "127.0.0.1", "[::1]"].contains(url.host ?? "")
  }
}

struct SignInStore {
  var account = "current"
  private static let logger = Logger(subsystem: "Ripcord", category: "SignInStore")

  private var query: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "Ripcord.SignIn",
      kSecAttrAccount as String: account,
    ]
  }

  func load() -> SavedSignIn? {
    var request = query
    request[kSecReturnData as String] = true
    var result: CFTypeRef?
    let status = SecItemCopyMatching(request as CFDictionary, &result)
    guard Self.check(status, operation: "read"), let data = result as? Data,
      let signIn = try? JSONDecoder().decode(SavedSignIn.self, from: data),
      let url = URL(string: signIn.serverAddress), SavedSignIn.canSave(for: url)
    else { return nil }
    return signIn
  }

  func save(_ signIn: SavedSignIn) {
    guard let data = try? JSONEncoder().encode(signIn) else { return }
    let item = [kSecValueData as String: data]
    let status = SecItemUpdate(query as CFDictionary, item as CFDictionary)
    if status == errSecItemNotFound {
      var request = query
      request[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      request[kSecValueData as String] = data
      Self.check(SecItemAdd(request as CFDictionary, nil), operation: "add")
    } else {
      Self.check(status, operation: "update")
    }
  }

  func clear() {
    Self.check(SecItemDelete(query as CFDictionary), operation: "delete")
  }

  @discardableResult
  private static func check(_ status: OSStatus, operation: String) -> Bool {
    if status != errSecSuccess && status != errSecItemNotFound {
      logger.error("Keychain \(operation, privacy: .public) failed (\(status))")
    }
    return status == errSecSuccess
  }
}
