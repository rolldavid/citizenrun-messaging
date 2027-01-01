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
  private var secrets = PasskeySecrets()
  private var files = Files(
    in: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0])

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

  /// Seconds that go on while the phone sleeps, and that nobody sets.
  private static var clock: Int { Int(clock_gettime_nsec_np(CLOCK_MONOTONIC) / 1_000_000_000) }

  /// Asks the person. The queue is free while the window of the system is open, and no device is needed.
  private func ask(
    _ promise: Promise, _ request: @escaping () throws -> PasskeyRequest
  ) {
    Task { @MainActor in
      do {
        let request = try request()
        guard let window = self.appContext?.utilities?.currentViewController()?.view.window else {
          // Before its first screen and after its last one the application has nobody to ask.
          throw CodeError(code: "passkey_cancelled")
        }
        let given = try await Passkey.answer(to: request, in: window)
        self.queue.async {
          promise.resolve(
            self.answer { ["answer": try self.keep(given, isForChats: request.isForChats)] })
        }
      } catch {
        promise.resolve(self.answer { throw error })
      }
    }
  }

  /// The secret stays here under a name, and JavaScript gets the name. What nobody keeps is wiped as it goes.
  private func keep(_ given: PasskeyAnswer, isForChats: Bool) throws -> String {
    let held = try secrets.keep(given, isForChats: isForChats, now: Self.clock)
    queue.asyncAfter(wallDeadline: .now() + .seconds(PasskeySecrets.seconds + 1)) { [weak self] in
      self?.secrets.clean(now: Self.clock)
    }
    return try given.text(held: held)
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

    AsyncFunction("call") { (handle: Int, name: String, input: String) -> [String: Any] in
      self.answer {
        let device = try self.find(handle).device
        guard let given = try self.secrets.given(call: name, input: input, now: Self.clock) else {
          return ["answer": try device.call(name, input)]
        }
        defer { given.output.wipe() }
        return ["answer": try device.hold(given)]
      }
    }.runOnQueue(queue)

    AsyncFunction("askPasskey") { (options: String, isForChats: Bool, promise: Promise) -> Void in
      self.ask(promise) { try PasskeyRequest(asking: options, isForChats: isForChats) }
    }.runOnQueue(queue)

    AsyncFunction("makePasskey") { (options: String, isForChats: Bool, promise: Promise) -> Void in
      self.ask(promise) { try PasskeyRequest(making: options, isForChats: isForChats) }
    }.runOnQueue(queue)

    AsyncFunction("forgetPasskey") { (id: String) -> [String: Any] in
      self.secrets.forget(id)
      return ["answer": ""]
    }.runOnQueue(queue)

    AsyncFunction("close") { (handle: Int) -> [String: Any] in
      self.devices[handle] = nil
      self.secrets.forget()
      return ["answer": ""]
    }.runOnQueue(queue)

    // While the key is not erased the device stays open, so that it can be asked for again.
    AsyncFunction("erase") { (handle: Int) -> [String: Any] in
      self.answer {
        let account = try self.queue.sync { try self.find(handle).account }
        try self.reach.run { try Keys.delete(account) }
        self.queue.sync {
          self.devices[handle] = nil
          self.secrets.forget()
          try? self.files.empty()
        }
        return ["answer": ""]
      }
    }.runOnQueue(waiting)

    AsyncFunction("storeDirectory") { () -> [String: Any] in
      self.answer { ["answer": try Store.directory().path] }
    }.runOnQueue(queue)

    AsyncFunction("filesDirectory") { () -> [String: Any] in
      self.answer { ["answer": try self.files.directory().path] }
    }.runOnQueue(queue)

    // What an application left that was ended goes before anybody asks for a file.
    OnCreate {
      self.queue.async { _ = try? self.files.directory() }
    }
  }
}
