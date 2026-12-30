// Two made-up devices talk through the C interface. Prints times in milliseconds.
import Foundation

let room = Array("room-1".utf8)

func swiftBytes(_ b: ChatBytes) -> [UInt8] {
  defer { chat_free(b) }
  guard let p = b.ptr else { fatalError("refused") }
  return Array(UnsafeBufferPointer(start: p, count: b.len))
}

func timed<T>(_ what: String, _ work: () -> T) -> T {
  let start = DispatchTime.now().uptimeNanoseconds
  let value = work()
  print(what, Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
  return value
}

func device(_ name: String) -> OpaquePointer { chat_new(Array(name.utf8), name.utf8.count) }

let ada = timed("make a device identity") { device("ada/1") }
let ben = device("ben/1")
let package = timed("key package") { swiftBytes(chat_key_package(ben)) }
precondition(chat_start(ada, room, room.count) == 1)
var welcome = ChatBytes(ptr: nil, len: 0)
_ = timed("add a device") {
  swiftBytes(chat_change(ada, room, room.count, package, package.count, nil, 0, &welcome))
}
precondition(chat_accepted(ada, room, room.count) == 1)
let ticket = swiftBytes(welcome)
let tree = swiftBytes(chat_tree(ada, room, room.count))
precondition(timed("join") { chat_join(ben, ticket, ticket.count, tree, tree.count) } == 1)

let words = Array("hello from Swift".utf8)
let sent = timed("send") { swiftBytes(chat_send(ada, room, room.count, words, words.count)) }
var body = ChatBytes(ptr: nil, len: 0)
precondition(timed("read") { chat_receive(ben, room, room.count, sent, sent.count, &body) } == 1)
precondition(swiftBytes(body) == words)

let out = Array("ben/1".utf8)
let commit = swiftBytes(chat_change(ada, room, room.count, nil, 0, out, out.count, nil))
precondition(chat_accepted(ada, room, room.count) == 1)
let secret = swiftBytes(chat_send(ada, room, room.count, words, words.count))
precondition(chat_receive(ben, room, room.count, secret, secret.count, nil) == 0)
precondition(chat_receive(ben, room, room.count, commit, commit.count, nil) == 3)
precondition(chat_receive(ben, room, room.count, secret, secret.count, nil) == 0)
let state = swiftBytes(chat_save(ada))
let again = timed("restore") { chat_restore(state, state.count) }
precondition(again != nil)
chat_close(ada); chat_close(ben); chat_close(again)
print("ok")
