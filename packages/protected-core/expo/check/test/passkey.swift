import Foundation

// What a request for a passkey asks the system, what its answer turns into, and where the secret goes, without
// a system that asks for one. Built and run by run-ios.sh.

func expect(_ isRight: Bool, _ what: String) {
  guard isRight else { fatalError(what) }
}
func code(_ work: () throws -> Void) -> String? {
  do { try work() } catch let error as CodeError { return error.code } catch { return "\(error)" }
  return nil
}
func object(_ text: String) -> NSDictionary {
  try! JSONSerialization.jsonObject(with: Data(text.utf8)) as! NSDictionary
}
let asking =
  #"{"challenge":"-_8","rpId":"example.org","allowCredentials":[{"type":"public-key","id":"AQI"}]}"#
let making =
  #"{"challenge":"-_8","rp":{"id":"example.org","name":"Example"},"user":{"id":"AQI","name":"ann","displayName":"Ann"},"excludeCredentials":[{"type":"public-key","id":"Aw"}],"authenticatorSelection":{"userVerification":"preferred"},"extensions":{"prf":{"eval":{"first":"AA"}}}}"#
let secret = Data((0..<32).map { 200 + $0 })

@main struct Test {
  static func main() throws {
    try requests()
    try answers()
    try secrets()
    print("the requests for a passkey are right")
  }

  static func requests() throws {
    let asked = try PasskeyRequest(asking: asking)
    expect(asked.challenge == Data([251, 255]) && asked.site == "example.org", "challenge and site")
    expect(asked.credentials == [Data([1, 2])], "credentials")
    expect(asked.person == nil, "nobody new")
    let made = try PasskeyRequest(making: making)
    expect(made.challenge == Data([251, 255]) && made.site == "example.org", "challenge and site")
    expect(made.credentials == [Data([3])], "those there already")
    expect(made.person == .init(id: Data([1, 2]), name: "ann", displayName: "Ann"), "the person")
    for wrong in [
      "", "[]", "{}", #"{"challenge":"","rpId":"example.org"}"#, #"{"challenge":"AQ","rpId":""}"#,
      #"{"challenge":"A+","rpId":"example.org"}"#,
      #"{"challenge":"AQ","rpId":"example.org","allowCredentials":[{"id":"="}]}"#,
    ] {
      expect(code { _ = try PasskeyRequest(asking: wrong) } == "malformed", wrong)
    }
    for (part, other) in [
      (#""-_8""#, #""""#), (#""id":"example.org","#, ""), (#""id":"AQI","#, ""),
      (#""name":"ann","#, ""), (#""id":"Aw""#, #""id":"""#),
    ] {
      let wrong = making.replacingOccurrences(of: part, with: other)
      expect(wrong != making, part)
      expect(code { _ = try PasskeyRequest(making: wrong) } == "malformed", wrong)
    }
  }

  /// Every field is named. Whatever a system says beside them, and the secret first of all, stays here.
  static func answers() throws {
    let id = Data([255, 254])
    let parts = PasskeyAnswer.Said.asked(
      authenticatorData: Data([2]), signature: Data([3]), person: Data([4]))
    let asked = PasskeyAnswer(
      credential: id, attachment: "platform", clientData: Data([1]), said: parts, secret: PasskeySecret(secret),
      canGiveSecret: true)
    let held = "00000000-0000-4000-8000-000000000001"
    let text = try asked.text(held: held)
    let given = object(text)
    expect(given["secret"] as? NSDictionary == ["type": "asked", "id": held], "a name")
    expect(given.count == 2, "nothing beside the answer")
    let words: NSDictionary = [
      "id": "__4", "rawId": "__4", "type": "public-key", "authenticatorAttachment": "platform",
      "response": [
        "clientDataJSON": "AQ", "authenticatorData": "Ag", "signature": "Aw", "userHandle": "BA",
      ],
      "clientExtensionResults": [:],
    ]
    expect(object(given["answer"] as! String) == words, "the words for signing in")

    let made = PasskeyAnswer(
      credential: id, attachment: nil, clientData: Data([1]), said: .made(attestation: Data([5])),
      secret: PasskeySecret(secret), canGiveSecret: true)
    let whole = try made.text(held: nil)
    let of = object(whole)
    expect(of["secret"] is NSNull && of["canGiveSecret"] as? Bool == true && of.count == 3, "no secret")
    let register: NSDictionary = [
      "id": "__4", "rawId": "__4", "type": "public-key",
      "response": ["clientDataJSON": "AQ", "attestationObject": "BQ"],
      "clientExtensionResults": [:],
    ]
    expect(object(of["answer"] as! String) == register, "the words of a new one")

    let forms = [
      Base64Url.text(secret), secret.base64EncodedString(),
      secret.map { String(format: "%02x", $0) }.joined(),
      secret.map { String($0) }.joined(separator: ","),
    ]
    for form in forms {
      expect(!text.contains(form) && !whole.contains(form), "the secret stays here")
    }
  }

  static func secrets() throws {
    func input(_ id: String, type: String = "asked") -> String {
      #"{"secret":{"type":"\#(type)","id":"\#(id)"},"now":1800000000}"#
    }
    var kept = PasskeySecrets()
    let one = kept.keep(credential: Data([255, 254]), output: PasskeySecret(secret), now: 10)!
    expect(try kept.filled(call: "begin", input: input(one), now: 10) == nil, "another call")
    expect(try kept.filled(call: "recovery.hold", input: "{", now: 10) == nil, "the core refuses it")
    expect(
      try kept.filled(call: "recovery.hold", input: input(one, type: "prf"), now: 10) == nil,
      "a secret of a page")
    let text = try kept.filled(call: "recovery.hold", input: input(one), now: 130)!
    let wanted: NSDictionary = [
      "secret": [
        "type": "prf", "credential": "__4", "output": ["$b": Base64Url.text(secret)],
      ],
      "now": 1_800_000_000,
    ]
    expect(object(text) == wanted, "the secret in place of its name")
    expect(text.contains("1800000000") && !text.contains("1800000000."), "a whole number")

    func take(_ id: String, at now: Int) -> String? {
      code { _ = try kept.filled(call: "recovery.hold", input: input(id), now: now) }
    }
    expect(take(one, at: 130) == "passkey_cancelled", "once")
    let two = kept.keep(credential: Data([1]), output: PasskeySecret(secret), now: 10)!
    expect(take(two, at: 131) == "passkey_cancelled", "two minutes")
    let three = (0..<3).map { _ in kept.keep(credential: Data([1]), output: PasskeySecret(secret), now: 10)! }
    expect(take(three[0], at: 10) == "passkey_cancelled", "two of them")
    expect(take(three[1], at: 10) == nil, "the one before the last")
    kept.forget()
    expect(take(three[2], at: 10) == "passkey_cancelled", "forgotten")
    expect(kept.keep(credential: Data([1]), output: PasskeySecret(Data(count: 31)), now: 0) == nil, "another length")

    // Wiped where it lies, by whoever is the last to hold it, while others hold it too.
    let given = PasskeySecret(Data(secret.map { $0 }))
    _ = kept.keep(credential: Data([1]), output: given, now: 10)!
    given.bytes.withUnsafeBytes { before in
      expect(before.contains { $0 != 0 }, "there")
    }
    let place = given.bytes.withUnsafeBytes { $0.baseAddress! }
    kept.forget()
    expect(given.bytes == Data(count: 32), "wiped")
    expect(given.bytes.withUnsafeBytes { $0.baseAddress! } == place, "and it is no copy that was")
  }
}
