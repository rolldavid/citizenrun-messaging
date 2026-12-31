import Foundation

/// The 32 bytes a passkey gives. There is one of them, however many hold it, so whoever wipes it wipes no copy.
final class PasskeySecret {
  private(set) var bytes: Data

  init(_ bytes: Data) {
    self.bytes = bytes
  }
  deinit { wipe() }

  func wipe() {
    let count = bytes.count
    bytes.resetBytes(in: 0..<count)
  }
}

/// What passkeys gave, until the core takes it: once, and two minutes later at most. Times are seconds of a
/// clock that nobody sets.
struct PasskeySecrets {
  static let seconds = 120
  /// One for a new passkey, and one of a passkey that allows it.
  private static let most = 2

  private var kept: [(id: String, credential: Data, output: PasskeySecret, until: Int)] = []

  /// The name of what is kept. Nil: this is no secret of a passkey.
  mutating func keep(credential: Data, output: PasskeySecret, now: Int) -> String? {
    guard output.bytes.count == 32 else { return nil }
    let id = UUID().uuidString.lowercased()
    kept.append((id, credential, output, now + Self.seconds))
    while kept.count > Self.most { drop(0) }
    return id
  }

  /// The input of `recovery.hold` with the secret in place of its name. Nil for every other call.
  mutating func filled(call: String, input: String, now: Int) throws -> String? {
    guard call == "recovery.hold",
      var given = (try? JSONSerialization.jsonObject(with: Data(input.utf8))) as? [String: Any],
      let secret = given["secret"] as? [String: Any], secret["type"] as? String == "asked"
    else { return nil }
    clean(now: now)
    guard let place = kept.firstIndex(where: { $0.id == secret["id"] as? String }) else {
      throw CodeError(code: "passkey_cancelled")
    }
    defer { drop(place) }
    given["secret"] = [
      "type": "prf",
      "credential": Base64Url.text(kept[place].credential),
      "output": ["$b": Base64Url.text(kept[place].output.bytes)],
    ]
    return String(decoding: try JSONSerialization.data(withJSONObject: given), as: UTF8.self)
  }

  mutating func clean(now: Int) {
    while let place = kept.firstIndex(where: { $0.until < now }) { drop(place) }
  }
  mutating func forget() {
    while !kept.isEmpty { drop(0) }
  }

  private mutating func drop(_ place: Int) {
    kept.remove(at: place).output.wipe()
  }
}
