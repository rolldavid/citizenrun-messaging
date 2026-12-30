import ExpoModulesCore

/// Gives calls and answers on, and no key. Every answer is an object: a rejected promise would carry
/// words of the system beside the code.
public final class ProtectedCoreModule: Module {
  /// The devices belong to this queue, and nothing on it waits for the system or for a person.
  private let queue = DispatchQueue(label: "protected-core", qos: .userInitiated)
  /// Where the Keychain is waited for. It is another process, and it can hang.
  private let waiting = DispatchQueue(label: "protected-core-waiting", qos: .userInitiated)
  private let reach = Limited("protected-core-keys", seconds: 15)
  private var devices: [Int: (account: String, device: Device)] = [:]
  private var count = 0

  private func answer(_ work: () throws -> [String: Any]) -> [String: Any] {
    do {
      return try work()
    } catch let error as CodeError {
      return ["error": error.code]
    } catch {
      return ["error": CodeError.internalError.code]
    }
  }

  private func find(_ handle: Int) throws -> (account: String, device: Device) {
    guard let found = devices[handle] else { throw CodeError.internalError }
    return found
  }

  /// A call that names a passkey asks the system first. The queue is free while its window is open.
  private func call(
    _ handle: Int, _ name: String, _ input: String, _ done: @escaping ([String: Any]) -> Void
  ) {
    var request: PasskeyRequest?
    let answered = answer {
      let device = try find(handle).device
      request = try PasskeyRequest(call: name, input: input)
      return request == nil ? ["answer": try device.call(name, input)] : [:]
    }
    guard let request else { return done(answered) }
    ask(request) { filled in
      self.queue.async {
        done(self.answer { ["answer": try self.find(handle).device.call(name, filled.get())] })
      }
    }
  }

  private func ask(_ request: PasskeyRequest, _ done: @escaping (Result<String, Error>) -> Void) {
    guard #available(iOS 18.0, *) else {
      return done(.failure(CodeError(code: "passkey_unsupported")))
    }
    Task { @MainActor in
      do {
        guard let window = self.appContext?.utilities?.currentViewController()?.view.window else {
          // Before its first screen and after its last one the application has nobody to ask.
          throw CodeError(code: "passkey_cancelled")
        }
        var (credential, output) = try await Passkey.ask(request, in: window)
        defer { output.resetBytes(in: 0..<output.count) }
        done(.success(try request.filled(credential: credential, output: output)))
      } catch {
        done(.failure(error))
      }
    }
  }

  public func definition() -> ModuleDefinition {
    Name("ProtectedCore")

    AsyncFunction("open") {
      (account: String, input: String, isKept: Bool, hasRecords: Bool) -> [String: Any] in
      self.answer {
        var key: Data
        if isKept {
          key = try self.reach.run {
            hasRecords ? try Keys.read(account) : try Keys.create(account)
          }
        } else {
          guard !hasRecords else { throw CodeError(code: "keys_unavailable") }
          key = try Keys.fresh()
        }
        defer { key.resetBytes(in: 0..<key.count) }
        return try self.queue.sync {
          let device = try Device(input: input, key: key)
          self.count += 1
          self.devices[self.count] = (account, device)
          return ["handle": self.count, "answer": device.id]
        }
      }
    }.runOnQueue(waiting)

    AsyncFunction("call") { (handle: Int, name: String, input: String, promise: Promise) -> Void in
      self.call(handle, name, input) { promise.resolve($0) }
    }.runOnQueue(queue)

    AsyncFunction("close") { (handle: Int) -> [String: Any] in
      self.devices[handle] = nil
      return ["answer": ""]
    }.runOnQueue(queue)

    // While the key is not erased the device stays open, so that it can be asked for again.
    AsyncFunction("erase") { (handle: Int) -> [String: Any] in
      self.answer {
        let account = try self.queue.sync { try self.find(handle).account }
        try self.reach.run { try Keys.delete(account) }
        self.queue.sync { self.devices[handle] = nil }
        return ["answer": ""]
      }
    }.runOnQueue(waiting)

    AsyncFunction("storeDirectory") { () -> [String: Any] in
      self.answer { ["answer": try Store.directory().path] }
    }.runOnQueue(queue)
  }
}
