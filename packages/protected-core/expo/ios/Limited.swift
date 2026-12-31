import Foundation

/// Work of the system that may take long or never end, on a queue of its own. Whoever asks is told
/// `keys_unavailable` after `seconds`. What has begun by then goes on, so the next piece waits for it, and
/// a late end of the one cannot undo the other. What has not begun by then never begins.
final class Limited {
  private let queue: DispatchQueue
  private let seconds: Double

  init(_ name: String, seconds: Double) {
    queue = DispatchQueue(label: name, qos: .userInitiated)
    self.seconds = seconds
  }

  func run<T>(_ work: @escaping () throws -> T) throws -> T {
    var result: Result<T, Error>?
    let item = DispatchWorkItem { result = Result(catching: work) }
    queue.async(execute: item)
    // `result` is read only when the work has ended.
    guard item.wait(timeout: .now() + seconds) == .success, let result else {
      item.cancel()
      throw CodeError(code: "keys_unavailable")
    }
    return try result.get()
  }
}
