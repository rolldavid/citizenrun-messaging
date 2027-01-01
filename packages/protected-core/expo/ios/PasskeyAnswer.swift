import Foundation

/// What a passkey said, taken from the system field by field. What JavaScript gets is made of the fields
/// named here and of nothing else, so the secret has no way into it.
struct PasskeyAnswer {
  enum Said {
    case asked(authenticatorData: Data, signature: Data, person: Data?)
    case made(attestation: Data)
  }

  let credential: Data
  let attachment: String?
  let clientData: Data
  let said: Said
  /// Goes to the core and to nobody else.
  let secret: PasskeySecret?
  /// Whether the system says that this passkey can give one.
  let canGiveSecret: Bool

  /// Whether the secret stands in something that would go on. No passkey does that by the rules, and here alone
  /// can it be seen.
  var givesSecretAway: Bool {
    guard let secret, !secret.bytes.isEmpty else { return false }
    let others: [Data?] =
      switch said {
      case .asked(let authenticatorData, let signature, let person): [authenticatorData, signature, person]
      case .made(let attestation): [attestation]
      }
    return ([credential, clientData] + others).contains { $0?.range(of: secret.bytes) != nil }
  }

  /// The answer of WebAuthn, for signing in.
  var words: [String: Any] {
    let id = Base64Url.text(credential)
    var response = ["clientDataJSON": Base64Url.text(clientData)]
    switch said {
    case .asked(let authenticatorData, let signature, let person):
      response["authenticatorData"] = Base64Url.text(authenticatorData)
      response["signature"] = Base64Url.text(signature)
      if let person, !person.isEmpty { response["userHandle"] = Base64Url.text(person) }
    case .made(let attestation):
      response["attestationObject"] = Base64Url.text(attestation)
    }
    var words: [String: Any] = [
      "id": id, "rawId": id, "type": "public-key", "response": response,
      "clientExtensionResults": [String: Any](),
    ]
    if let attachment { words["authenticatorAttachment"] = attachment }
    return words
  }

  /// For JavaScript. `held`: the name under which the secret waits, nil when there is none.
  func text(held: String?) throws -> String {
    var given: [String: Any] = ["answer": try Self.json(words), "secret": NSNull()]
    if let held { given["secret"] = ["type": "asked", "id": held] }
    if case .made = said { given["canGiveSecret"] = canGiveSecret }
    return try Self.json(given)
  }

  private static func json(_ value: [String: Any]) throws -> String {
    String(decoding: try JSONSerialization.data(withJSONObject: value), as: UTF8.self)
  }
}
