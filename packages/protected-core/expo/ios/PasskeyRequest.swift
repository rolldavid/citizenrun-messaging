import Foundation

/// A call that wants the secret of a passkey: what the system is asked, and where its answer goes.
struct PasskeyRequest {
  /// What the passkey gives its secret for. The same on every system.
  static let salt = Data("protected-chat recovery v1".utf8)
  private static let calls: Set = ["recovery.create", "recovery.check", "recovery.restore"]

  let challenge: Data
  let site: String
  /// Empty: any passkey of the site.
  let credentials: [Data]
  let verification: String
  private let input: [String: Any]

  /// Nil for every call that brings what it needs.
  init?(call: String, input: String) throws {
    guard Self.calls.contains(call),
      let given = Self.object(input),
      let secret = given["secret"] as? [String: Any],
      secret["type"] as? String == "ask"
    else { return nil }
    guard let options = (secret["options"] as? String).flatMap(Self.object),
      let challenge = (options["challenge"] as? String).flatMap(Self.bytes), !challenge.isEmpty,
      let site = options["rpId"] as? String, !site.isEmpty
    else { throw CodeError(code: "malformed") }
    let allowed = options["allowCredentials"] as? [[String: Any]] ?? []
    self.credentials = try allowed.map { one in
      guard let id = (one["id"] as? String).flatMap(Self.bytes), !id.isEmpty else {
        throw CodeError(code: "malformed")
      }
      return id
    }
    self.challenge = challenge
    self.site = site
    self.verification = options["userVerification"] as? String ?? "required"
    self.input = given
  }

  /// The input of the call with the secret in place of the question.
  func filled(credential: Data, output: Data) throws -> String {
    guard output.count == 32 else { throw CodeError(code: "passkey_unsupported") }
    var input = input
    input["secret"] = [
      "type": "prf",
      "credential": Self.text(credential),
      "output": ["$b": Self.text(output)],
    ]
    return String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
  }

  private static func object(_ text: String) -> [String: Any]? {
    (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any]
  }

  /// Base64url without padding, as everywhere in the interface.
  private static func text(_ bytes: Data) -> String {
    bytes.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
  private static func bytes(_ text: String) -> Data? {
    guard !text.contains(where: { "+/=".contains($0) }) else { return nil }
    let plain = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    return Data(base64Encoded: plain + String(repeating: "=", count: (4 - plain.count % 4) % 4))
  }
}
