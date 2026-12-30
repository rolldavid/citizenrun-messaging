import Foundation
import Security

/// The keys of the records, one for each account, in the Keychain of this device alone: readable after
/// the first unlock, never in a backup that another device can open, never in iCloud.
enum Keys {
  static let service = "protected-core"

  private static func query(_ account: String) -> [CFString: Any] {
    [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: service,
      kSecAttrAccount: account,
      kSecAttrSynchronizable: false,
      kSecUseDataProtectionKeychain: true,
    ]
  }

  static func fresh() throws -> Data {
    var key = Data(count: 32)
    let status = key.withUnsafeMutableBytes { bytes in
      SecRandomCopyBytes(kSecRandomDefault, bytes.count, bytes.baseAddress!)
    }
    guard status == errSecSuccess else { throw CodeError(code: "keys_unavailable") }
    return key
  }

  static func read(_ account: String) throws -> Data {
    var query = query(account)
    query[kSecReturnData] = true
    var found: CFTypeRef?
    switch SecItemCopyMatching(query as CFDictionary, &found) {
    case errSecSuccess:
      guard let key = found as? Data, key.count == 32 else { throw CodeError(code: "state_damaged") }
      return key
    case errSecItemNotFound:
      throw CodeError(code: "state_damaged")
    default:
      // Before the first unlock, above all.
      throw CodeError(code: "keys_unavailable")
    }
  }

  /// Replaces what an earlier installation left: the Keychain outlives the application.
  static func create(_ account: String) throws -> Data {
    try delete(account)
    let key = try fresh()
    var query = query(account)
    query[kSecValueData] = key
    query[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    guard SecItemAdd(query as CFDictionary, nil) == errSecSuccess else {
      throw CodeError(code: "keys_unavailable")
    }
    return key
  }

  static func delete(_ account: String) throws {
    let status = SecItemDelete(query(account) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw CodeError(code: "keys_unavailable")
    }
  }
}
