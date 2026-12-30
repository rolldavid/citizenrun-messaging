import Foundation

// What a call with a passkey turns into, without a system that asks for one. Built and run by run-ios.sh.

func expect(_ isRight: Bool, _ what: String) {
  guard isRight else { fatalError(what) }
}
func code(_ work: () throws -> Void) -> String? {
  do { try work() } catch let error as CodeError { return error.code } catch { return "\(error)" }
  return nil
}
func input(_ options: String, type: String = "ask") -> String {
  let text = String(decoding: try! JSONEncoder().encode([options]), as: UTF8.self).dropFirst().dropLast()
  return #"{"secret":{"type":"\#(type)","options":\#(text)},"sealed":{"$b":"AQID"},"now":1800000000}"#
}
let options =
  #"{"challenge":"-_8","rpId":"example.org","allowCredentials":[{"type":"public-key","id":"AQI"}]}"#

@main struct Test {
  static func main() throws {
    let asked = try PasskeyRequest(call: "recovery.check", input: input(options))
    guard let asked else { fatalError("a question") }
    expect(asked.challenge == Data([251, 255]) && asked.site == "example.org", "challenge and site")
    expect(asked.credentials == [Data([1, 2])] && asked.verification == "required", "credentials")

    let text = try asked.filled(credential: Data([255, 254]), output: Data(repeating: 255, count: 32))
    let filled = try JSONSerialization.jsonObject(with: Data(text.utf8)) as! NSDictionary
    let wanted: NSDictionary = [
      "secret": [
        "type": "prf", "credential": "__4",
        "output": ["$b": String(repeating: "_", count: 42) + "8"],
      ],
      "sealed": ["$b": "AQID"], "now": 1_800_000_000,
    ]
    expect(filled == wanted, "the rest stays")
    expect(text.contains("1800000000") && !text.contains("1800000000."), "a whole number")
    expect(
      code { _ = try asked.filled(credential: Data([1]), output: Data(count: 31)) }
        == "passkey_unsupported", "another length")

    expect(try PasskeyRequest(call: "begin", input: input(options)) == nil, "another call")
    expect(try PasskeyRequest(call: "recovery.check", input: input("", type: "prf")) == nil, "a secret")
    expect(try PasskeyRequest(call: "recovery.check", input: "{") == nil, "the core refuses it")
    for wrong in [
      "", "[]", "{}", #"{"challenge":"","rpId":"example.org"}"#, #"{"challenge":"AQ","rpId":""}"#,
      #"{"challenge":"A+","rpId":"example.org"}"#,
      #"{"challenge":"AQ","rpId":"example.org","allowCredentials":[{"id":"="}]}"#,
    ] {
      let found = code { _ = try PasskeyRequest(call: "recovery.create", input: input(wrong)) }
      expect(found == "malformed", wrong)
    }
    print("the requests for a passkey are right")
  }
}
