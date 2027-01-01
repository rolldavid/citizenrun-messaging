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

  /// The name under which the secret of an answer waits. Nil: there is none, or it is not for the chats. What is
  /// not kept is wiped.
  mutating func keep(_ answer: PasskeyAnswer, isForChats: Bool, now: Int) throws -> String? {
    guard !answer.givesSecretAway else {
      answer.secret?.wipe()
      throw CodeError(code: "passkey_unsupported")
    }
    guard let secret = answer.secret else { return nil }
    let id = isForChats ? keep(credential: answer.credential, output: secret, now: now) : nil
    if id == nil { secret.wipe() }
    return id
  }

  /// The name of what is kept. Nil: this is no secret of a passkey.
  mutating func keep(credential: Data, output: PasskeySecret, now: Int) -> String? {
    guard output.bytes.count == 32 else { return nil }
    let id = UUID().uuidString.lowercased()
    kept.append((id, credential, output, now + Self.seconds))
    while kept.count > Self.most { drop(0) }
    return id
  }

  /// What `recovery.hold` names. The secret stays bytes, for nobody can wipe a text. `now` is the time of the
  /// call, in seconds since 1970.
  struct Given {
    let credential: Data
    let output: PasskeySecret
    let now: UInt64
  }

  private struct Asked: Decodable {
    struct Secret: Decodable {
      let type: String
      let id: String
    }
    let secret: Secret
  }
  private struct Time: Decodable {
    let now: UInt64
  }

  /// Nil for every other call, and for one that has the secret itself. Whoever takes it wipes it.
  mutating func given(call: String, input: String, now: Int) throws -> Given? {
    let input = Data(input.utf8)
    guard call == "recovery.hold", let asked = try? JSONDecoder().decode(Asked.self, from: input),
      asked.secret.type == "asked"
    else { return nil }
    clean(now: now)
    guard let time = try? JSONDecoder().decode(Time.self, from: input) else {
      throw CodeError(code: "malformed")
    }
    guard let place = kept.firstIndex(where: { $0.id == asked.secret.id }) else {
      throw CodeError(code: "passkey_cancelled")
    }
    let one = kept.remove(at: place)
    return Given(credential: one.credential, output: one.output, now: time.now)
  }

  mutating func clean(now: Int) {
    while let place = kept.firstIndex(where: { $0.until < now }) { drop(place) }
  }
  /// A name that is not known, or not any more, is nothing to do.
  mutating func forget(_ id: String) {
    while let place = kept.firstIndex(where: { $0.id == id }) { drop(place) }
  }
  mutating func forget() {
    while !kept.isEmpty { drop(0) }
  }

  private mutating func drop(_ place: Int) {
    kept.remove(at: place).output.wipe()
  }
}
