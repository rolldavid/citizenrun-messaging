import Foundation

// A system that takes long, or never answers.

func expect(_ isRight: Bool, _ what: String) {
  guard isRight else {
    print("failed: \(what)")
    exit(1)
  }
}

@main
enum WaitingTest {
  static func main() throws {
    let limited = Limited("test", seconds: 0.2)
    let end = DispatchSemaphore(value: 0)
    func code(_ work: @escaping () throws -> Void) -> String? {
      do {
        try limited.run(work)
        return nil
      } catch {
        return (error as? CodeError)?.code
      }
    }

    expect(try limited.run { 7 } == 7, "an answer")
    expect(code { throw CodeError(code: "state_damaged") } == "state_damaged", "a code")

    var order: [String] = []
    expect(
      code {
        end.wait()
        order.append("first")
      } == "keys_unavailable", "no answer")
    expect(code { order.append("never") } == "keys_unavailable", "behind what has no answer")
    end.signal()
    expect(try limited.run { order + ["second"] } == ["first", "second"], "the order")
    print("keys that cannot be reached hold nobody")
  }
}
