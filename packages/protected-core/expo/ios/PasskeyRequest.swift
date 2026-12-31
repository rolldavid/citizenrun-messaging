import Foundation

/// What the system is asked for, out of the request of WebAuthn. Its extensions are ours alone.
struct PasskeyRequest {
  /// Whom a new passkey is for.
  struct Person: Equatable {
    let id: Data
    let name: String
    let displayName: String?
  }

  /// What a passkey gives its secret for. The same on every system.
  static let salt = Data("protected-chat recovery v1".utf8)

  let challenge: Data
  let site: String
  /// Asking: those that may answer, and any of the site when there are none. Making: those there already.
  let credentials: [Data]
  let verification: String
  /// Nil when a passkey that is there is asked.
  let person: Person?

  init(asking options: String) throws {
    let given = try Self.object(options)
    try self.init(
      given, site: given["rpId"], credentials: given["allowCredentials"],
      verification: given["userVerification"], person: nil)
  }

  init(making options: String) throws {
    let given = try Self.object(options)
    let site = given["rp"] as? [String: Any]
    let chosen = given["authenticatorSelection"] as? [String: Any]
    guard let user = given["user"] as? [String: Any],
      let id = (user["id"] as? String).flatMap(Base64Url.bytes), !id.isEmpty,
      let name = user["name"] as? String, !name.isEmpty
    else { throw CodeError(code: "malformed") }
    try self.init(
      given, site: site?["id"], credentials: given["excludeCredentials"],
      verification: chosen?["userVerification"],
      person: Person(id: id, name: name, displayName: user["displayName"] as? String))
  }

  private init(
    _ given: [String: Any], site: Any?, credentials: Any?, verification: Any?, person: Person?
  ) throws {
    guard let challenge = (given["challenge"] as? String).flatMap(Base64Url.bytes), !challenge.isEmpty,
      let site = site as? String, !site.isEmpty
    else { throw CodeError(code: "malformed") }
    self.credentials = try (credentials as? [[String: Any]] ?? []).map { one in
      guard let id = (one["id"] as? String).flatMap(Base64Url.bytes), !id.isEmpty else {
        throw CodeError(code: "malformed")
      }
      return id
    }
    self.challenge = challenge
    self.site = site
    self.verification = verification as? String ?? "required"
    self.person = person
  }

  private static func object(_ text: String) throws -> [String: Any] {
    let given = try? JSONSerialization.jsonObject(with: Data(text.utf8))
    guard let given = given as? [String: Any] else { throw CodeError(code: "malformed") }
    return given
  }
}

/// Without padding, as everywhere in the interface.
enum Base64Url {
  static func text(_ bytes: Data) -> String {
    bytes.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
  static func bytes(_ text: String) -> Data? {
    guard !text.contains(where: { "+/=".contains($0) }) else { return nil }
    let plain = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    return Data(base64Encoded: plain + String(repeating: "=", count: (4 - plain.count % 4) % 4))
  }
}
