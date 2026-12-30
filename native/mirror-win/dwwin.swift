// dwwin: reports the bounds of ONE window owned by one process, as strict one-line JSON.
//
// Reads only CGWindowListCopyWindowInfo metadata (window number, owner pid, layer, bounds, on-screen flag) plus the
// frontmost application's pid. It never reads window titles, never captures pixels, never uses Accessibility, and never
// signals or inspects any process other than a kill(pid, 0) liveness check on the pid it was given.
//
// Window binding (version 2). A qualifying window is a layer-0 window of the owner of at least 32x32 points with a
// window number of at most 999999999. The helper binds to a window only when the owner has EXACTLY ONE qualifying
// window in two consecutive samples with the same window number. If it ever sees two or more qualifying windows
// before it has bound, it refuses for good ("ambiguous" once, then "refused"): it never picks the largest or newest.
// Once bound, it reports only the bound window, identified by its window number and owner pid on every sample, and
// ignores other windows of the same owner (their count is reported as "aux"). When the bound window is no longer a
// qualifying window of the owner, it reports "lost" for good: it never rebinds to another window.
//
// Usage: dwwin --pid <n> [--interval-ms <50..5000>] [--max-samples <n>]
// Lifeline: the helper exits 0 when stdin reaches EOF, so a parent that dies or closes the pipe cannot orphan it.
// Output lines (version 2, fixed key order):
//   {"v":2,"k":"hello"}
//   {"v":2,"k":"win","id":N,"x":N,"y":N,"w":N,"h":N,"on":B,"fs":B,"front":N|null,"aux":N}
//   {"v":2,"k":"none"}          no qualifying window yet (or none while still unbound)
//   {"v":2,"k":"ambiguous","n":N}  two or more qualifying windows before binding (the helper then refuses for good)
//   {"v":2,"k":"refused"}       sticky, after an ambiguous sample
//   {"v":2,"k":"lost"}          sticky, the bound window is gone or no longer qualifies
//   {"v":2,"k":"gone"}          pid no longer exists; the helper exits 0 after this line
import AppKit
import CoreGraphics
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

func usage() -> Never {
  FileHandle.standardError.write(Data("usage: dwwin --pid <n> [--interval-ms <50..5000>] [--max-samples <n>]\n".utf8))
  exit(2)
}

var pid: Int32 = 0
var intervalMs = 250
var maxSamples = Int.max
var args = Array(CommandLine.arguments.dropFirst())
while !args.isEmpty {
  let flag = args.removeFirst()
  guard !args.isEmpty, let value = Int(args.removeFirst()) else { usage() }
  switch flag {
  case "--pid": guard value > 1, value <= Int(Int32.max) else { usage() }; pid = Int32(value)
  case "--interval-ms": guard value >= 50, value <= 5000 else { usage() }; intervalMs = value
  case "--max-samples": guard value >= 1 else { usage() }; maxSamples = value
  default: usage()
  }
}
if pid == 0 || pid == getpid() { usage() }

// stdin EOF is the lifeline
let lifeline = Thread {
  var byte: UInt8 = 0
  while true {
    let n = read(0, &byte, 1)
    if n == 0 { exit(0) }
    if n < 0 && errno != EINTR { exit(0) }
  }
}
lifeline.start()

func emit(_ s: String) {
  print(s)
  fflush(stdout)
}

func displayBounds() -> [CGRect] {
  var count: UInt32 = 0
  guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
  var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
  guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
  return ids.prefix(Int(count)).map { CGDisplayBounds($0) }
}

enum Phase { case unbound, bound(Int), refused, lost }
var phase = Phase.unbound
var pendingId: Int? = nil

func qualifying(_ list: [[String: Any]]) -> [(Int, CGRect, Bool)] {
  var found: [(Int, CGRect, Bool)] = []
  for w in list {
    guard (w[kCGWindowOwnerPID as String] as? Int32) == pid || (w[kCGWindowOwnerPID as String] as? Int) == Int(pid) else { continue }
    guard (w[kCGWindowLayer as String] as? Int) == 0 else { continue }
    guard let number = w[kCGWindowNumber as String] as? Int, number > 0, number <= 999_999_999 else { continue }
    guard let b = w[kCGWindowBounds as String] as? [String: Any],
          let rect = CGRect(dictionaryRepresentation: b as CFDictionary) else { continue }
    if rect.width < 32 || rect.height < 32 { continue }
    let on = (w[kCGWindowIsOnscreen as String] as? Bool) ?? false
    found.append((number, rect, on))
  }
  return found
}

func sample() -> String {
  if kill(pid, 0) != 0 && errno == ESRCH { return "{\"v\":2,\"k\":\"gone\"}" }
  let opts: CGWindowListOption = [.optionAll, .excludeDesktopElements]
  guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
    pendingId = nil // a missed sample breaks the two-consecutive-sample confirmation
    return "{\"v\":2,\"k\":\"none\"}"
  }
  let found = qualifying(list)
  switch phase {
  case .refused: return "{\"v\":2,\"k\":\"refused\"}"
  case .lost: return "{\"v\":2,\"k\":\"lost\"}"
  case .unbound:
    if found.count > 1 { phase = .refused; return "{\"v\":2,\"k\":\"ambiguous\",\"n\":\(found.count)}" }
    guard let only = found.first else { pendingId = nil; return "{\"v\":2,\"k\":\"none\"}" }
    if pendingId == only.0 { phase = .bound(only.0); return describe(only, aux: 0) }
    pendingId = only.0
    return "{\"v\":2,\"k\":\"none\"}"
  case .bound(let id):
    let mine = found.filter { $0.0 == id }
    guard mine.count == 1 else { phase = .lost; return "{\"v\":2,\"k\":\"lost\"}" }
    return describe(mine[0], aux: found.count - 1)
  }
}

func describe(_ c: (Int, CGRect, Bool), aux: Int) -> String {
  let (id, r, on) = c
  let fs = displayBounds().contains { $0.equalTo(r) }
  let front = NSWorkspace.shared.frontmostApplication.map { String($0.processIdentifier) } ?? "null"
  let x = Int(r.origin.x.rounded()), y = Int(r.origin.y.rounded())
  let w = Int(r.width.rounded()), h = Int(r.height.rounded())
  return "{\"v\":2,\"k\":\"win\",\"id\":\(id),\"x\":\(x),\"y\":\(y),\"w\":\(w),\"h\":\(h),\"on\":\(on),\"fs\":\(fs),\"front\":\(front),\"aux\":\(min(aux, 99))}"
}

emit("{\"v\":2,\"k\":\"hello\"}")
var taken = 0
while taken < maxSamples {
  let line = sample()
  emit(line)
  taken += 1
  if line.contains("\"k\":\"gone\"") { exit(0) }
  // a run loop (not sleep) lets NSWorkspace keep frontmostApplication current
  RunLoop.current.run(until: Date(timeIntervalSinceNow: Double(intervalMs) / 1000))
}
exit(0)
