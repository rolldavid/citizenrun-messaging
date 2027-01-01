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
    try given()
    print("the requests for a passkey are right")
  }

  static func requests() throws {
    let asked = try PasskeyRequest(asking: asking, isForChats: false)
    expect(!asked.isForChats, "no secret is asked for")
    expect(asked.challenge == Data([251, 255]) && asked.site == "example.org", "challenge and site")
    expect(asked.credentials == [Data([1, 2])], "credentials")
    expect(asked.person == nil, "nobody new")
    let made = try PasskeyRequest(making: making, isForChats: true)
    expect(made.isForChats, "a secret is asked for")
    expect(made.challenge == Data([251, 255]) && made.site == "example.org", "challenge and site")
    expect(made.credentials == [Data([3])], "those there already")
    expect(made.person == .init(id: Data([1, 2]), name: "ann", displayName: "Ann"), "the person")
    for wrong in [
      "", "[]", "{}", #"{"challenge":"","rpId":"example.org"}"#, #"{"challenge":"AQ","rpId":""}"#,
      #"{"challenge":"A+","rpId":"example.org"}"#,
      #"{"challenge":"AQ","rpId":"example.org","allowCredentials":[{"id":"="}]}"#,
    ] {
      expect(code { _ = try PasskeyRequest(asking: wrong, isForChats: true) } == "malformed", wrong)
    }
    for (part, other) in [
      (#""-_8""#, #""""#), (#""id":"example.org","#, ""), (#""id":"AQI","#, ""),
      (#""name":"ann","#, ""), (#""id":"Aw""#, #""id":"""#),
    ] {
      let wrong = making.replacingOccurrences(of: part, with: other)
      expect(wrong != making, part)
      expect(code { _ = try PasskeyRequest(making: wrong, isForChats: true) } == "malformed", wrong)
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

  /// What is kept of an answer, and that none goes on which has the secret in one of its fields.
  static func given() throws {
    let other = Data([9, 9])
    func answer(
      credential: Data = Data([1]), clientData: Data = Data([1]), said: PasskeyAnswer.Said, _ secret: PasskeySecret?
    ) -> PasskeyAnswer {
      PasskeyAnswer(
        credential: credential, attachment: nil, clientData: clientData, said: said, secret: secret,
        canGiveSecret: true)
    }
    func fresh() -> PasskeySecret { PasskeySecret(Data(secret.map { $0 })) }
    func asked(_ data: Data = Data([2]), _ signature: Data = Data([3]), _ person: Data? = nil) -> PasskeyAnswer.Said {
      .asked(authenticatorData: data, signature: signature, person: person)
    }
    var kept = PasskeySecrets()
    // An ordinary touch keeps nothing, also of a passkey that gives what nobody asked for.
    let unasked = fresh()
    expect(try kept.keep(answer(said: asked(), unasked), isForChats: false, now: 0) == nil, "not for the chats")
    expect(unasked.bytes == Data(count: 32), "and wiped")
    expect(try kept.keep(answer(said: asked(), nil), isForChats: true, now: 0) == nil, "none was given")
    expect(try kept.keep(answer(said: asked(), fresh()), isForChats: true, now: 0) != nil, "kept")

    let inside = other + secret + other
    for (place, build) in [
      ("the id", { answer(credential: inside, said: asked(), $0) }),
      ("the words of the page", { answer(clientData: inside, said: asked(), $0) }),
      ("the signed bytes", { answer(said: asked(inside), $0) }),
      ("the signature", { answer(said: asked(Data([2]), secret), $0) }),
      ("the person", { answer(said: asked(Data([2]), Data([3]), inside), $0) }),
      ("a new one", { answer(said: .made(attestation: inside), $0) }),
    ] as [(String, (PasskeySecret) -> PasskeyAnswer)] {
      for isForChats in [true, false] {
        let mine = fresh()
        let refused = code { _ = try kept.keep(build(mine), isForChats: isForChats, now: 0) }
        expect(refused == "passkey_unsupported" && mine.bytes == Data(count: 32), "the secret in \(place)")
      }
    }
  }

  static func secrets() throws {
    func input(_ id: String, type: String = "asked") -> String {
      #"{"secret":{"type":"\#(type)","id":"\#(id)"},"now":1800000000}"#
    }
    var kept = PasskeySecrets()
    let one = kept.keep(credential: Data([255, 254]), output: PasskeySecret(secret), now: 10)!
    expect(try kept.given(call: "begin", input: input(one), now: 10) == nil, "another call")
    expect(try kept.given(call: "recovery.hold", input: "{", now: 10) == nil, "the core refuses it")
    expect(
      try kept.given(call: "recovery.hold", input: input(one, type: "prf"), now: 10) == nil,
      "a secret of a page")
    for now in ["-1", "0.5", "null", "true", #""1""#] {
      let wrong = input(one).replacingOccurrences(of: "1800000000", with: now)
      expect(
        code { _ = try kept.given(call: "recovery.hold", input: wrong, now: 10) } == "malformed",
        "no time: \(now)")
    }
    let given = try kept.given(call: "recovery.hold", input: input(one), now: 130)!
    expect(given.credential == Data([255, 254]) && given.now == 1_800_000_000, "what goes with it")
    expect(given.output.bytes == secret, "the bytes themselves")

    func take(_ id: String, at now: Int) -> String? {
      code { _ = try kept.given(call: "recovery.hold", input: input(id), now: now) }
    }
    expect(take(one, at: 130) == "passkey_cancelled", "once")
    let two = kept.keep(credential: Data([1]), output: PasskeySecret(secret), now: 10)!
    expect(take(two, at: 131) == "passkey_cancelled", "two minutes")
    // By its name alone, and no name is an error: unknown, taken, or of something that was wiped.
    let four = (0..<2).map { _ in kept.keep(credential: Data([1]), output: PasskeySecret(secret), now: 10)! }
    for id in [four[0], four[0], one, "", "another"] { kept.forget(id) }
    expect(take(four[0], at: 10) == "passkey_cancelled", "let go")
    expect(take(four[1], at: 10) == nil, "and not the other one")
    let three = (0..<3).map { _ in kept.keep(credential: Data([1]), output: PasskeySecret(secret), now: 10)! }
    expect(take(three[0], at: 10) == "passkey_cancelled", "two of them")
    expect(take(three[1], at: 10) == nil, "the one before the last")
    kept.forget()
    expect(take(three[2], at: 10) == "passkey_cancelled", "forgotten")
    expect(kept.keep(credential: Data([1]), output: PasskeySecret(Data(count: 31)), now: 0) == nil, "another length")

    // Wiped where it lies, by whoever is the last to hold it, while others hold it too.
    let mine = PasskeySecret(Data(secret.map { $0 }))
    _ = kept.keep(credential: Data([1]), output: mine, now: 10)!
    mine.bytes.withUnsafeBytes { before in
      expect(before.contains { $0 != 0 }, "there")
    }
    let place = mine.bytes.withUnsafeBytes { $0.baseAddress! }
    kept.forget()
    expect(mine.bytes == Data(count: 32), "wiped")
    expect(mine.bytes.withUnsafeBytes { $0.baseAddress! } == place, "and it is no copy that was")
    // Whoever takes it for the core has the same one, and no other.
    let next = PasskeySecret(Data(secret.map { $0 }))
    let id = kept.keep(credential: Data([1]), output: next, now: 10)!
    let taken = try kept.given(call: "recovery.hold", input: input(id), now: 10)!
    expect(taken.output === next, "not a copy")
    taken.output.wipe()
    expect(next.bytes == Data(count: 32), "wiped after the call")
  }
}
