// Orqestria's helper for native apps on macOS: it lists the windows of the processes Orqestria
// started, reads their accessibility tree and sends mouse and keyboard events to those processes
// only (never to the frontmost app or the global cursor). It prints one JSON object per call.
//
//   app-helper access [--prompt]          {"accessibility":bool,"screen":bool}
//   app-helper windows <pid>...           {"windows":[{"id","pid","title","x","y","width","height"}]}
//   app-helper tree <pid> [maxNodes]      {"nodes":[{"id","depth","role","title","value","x","y","width","height","enabled"}]}
//   app-helper press <pid> <id>           AXPress on the element of that id (a path such as 0.2.1)
//   app-helper click <pid> <x> <y> [left|right|double]   screen coordinates, in points
//   app-helper scroll <pid> <x> <y> <dy>
//   app-helper type <pid> <text>
//   app-helper key <pid> <combo>          for example cmd+s, return, escape, shift+tab, left
//   app-helper focus <pid>                brings the app to the front (menu shortcuts, games)
//   app-helper own <program> [args...]    runs a program as its own owner for macOS privacy (TCC): it is asked
//                                         about itself, not about Orqestria, and inherits none of Orqestria's
//                                         permissions; waits for it and ends as it ends
//
// Built with the release (packages/mac) or, in a checkout, by `swiftc` on first use.
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

func emit(_ value: Any) -> Never {
  let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
  exit(0)
}

func fail(_ code: String, _ detail: String = "") -> Never {
  let data = try! JSONSerialization.data(withJSONObject: ["error": code, "detail": detail], options: [.sortedKeys])
  FileHandle.standardError.write(data)
  FileHandle.standardError.write("\n".data(using: .utf8)!)
  exit(2)
}

let args = Array(CommandLine.arguments.dropFirst())

/// `--window <id>`: the window a mouse event is for (CGWindowID).
func windowArg() -> Int64? {
  guard let at = args.firstIndex(of: "--window"), at + 1 < args.count, let id = Int64(args[at + 1]) else { return nil }
  return id
}

guard let command = args.first else { fail("usage") }

func pidArg(_ index: Int) -> pid_t {
  guard args.count > index, let value = Int32(args[index]), value > 0 else { fail("usage", "pid") }
  return value
}

func numberArg(_ index: Int) -> Double {
  guard args.count > index, let value = Double(args[index]), value.isFinite else { fail("usage", "number") }
  return value
}

// --- Access ---------------------------------------------------------------------------------

func access(prompt: Bool) -> [String: Bool] {
  let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: prompt] as CFDictionary
  let accessibility = AXIsProcessTrustedWithOptions(options)
  var screen = CGPreflightScreenCaptureAccess()
  if prompt && !screen { screen = CGRequestScreenCaptureAccess() }
  return ["accessibility": accessibility, "screen": screen]
}

// --- Windows --------------------------------------------------------------------------------

func windows(of pids: Set<pid_t>) -> [[String: Any]] {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
  return list.compactMap { info in
    guard let pid = info[kCGWindowOwnerPID as String] as? pid_t, pids.contains(pid),
          let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
          let id = info[kCGWindowNumber as String] as? Int,
          let bounds = info[kCGWindowBounds as String] as? [String: Double] else { return nil }
    let width = bounds["Width"] ?? 0, height = bounds["Height"] ?? 0
    if width < 2 || height < 2 { return nil }
    return ["id": id, "pid": Int(pid), "title": info[kCGWindowName as String] as? String ?? "",
            "x": bounds["X"] ?? 0, "y": bounds["Y"] ?? 0, "width": width, "height": height]
  }
}

// --- Accessibility tree ---------------------------------------------------------------------

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func text(_ element: AXUIElement, _ name: String) -> String? {
  guard let value = attribute(element, name) else { return nil }
  if let string = value as? String { return string.isEmpty ? nil : String(string.prefix(300)) }
  if let number = value as? NSNumber { return number.stringValue }
  return nil
}

func frame(_ element: AXUIElement) -> CGRect? {
  guard let position = attribute(element, kAXPositionAttribute), let size = attribute(element, kAXSizeAttribute),
        CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
  var point = CGPoint.zero, extent = CGSize.zero
  guard AXValueGetValue(position as! AXValue, .cgPoint, &point), AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
  return CGRect(origin: point, size: extent)
}

func children(_ element: AXUIElement) -> [AXUIElement] {
  (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

func tree(pid: pid_t, maxNodes: Int) -> [[String: Any]] {
  var nodes: [[String: Any]] = []
  func walk(_ element: AXUIElement, _ id: String, _ depth: Int) {
    if nodes.count >= maxNodes || depth > 40 { return }
    var node: [String: Any] = ["id": id, "depth": depth, "role": text(element, kAXRoleAttribute) ?? ""]
    if let title = text(element, kAXTitleAttribute) ?? text(element, kAXDescriptionAttribute) ?? text(element, kAXHelpAttribute) { node["title"] = title }
    if let value = text(element, kAXValueAttribute) { node["value"] = value }
    if let box = frame(element) { node["x"] = box.minX; node["y"] = box.minY; node["width"] = box.width; node["height"] = box.height }
    if let enabled = attribute(element, kAXEnabledAttribute) as? Bool, !enabled { node["enabled"] = false }
    nodes.append(node)
    for (index, child) in children(element).enumerated() { walk(child, "\(id).\(index)", depth + 1) }
  }
  walk(AXUIElementCreateApplication(pid), "0", 0)
  return nodes
}

func element(pid: pid_t, id: String) -> AXUIElement {
  let parts = id.split(separator: ".").map { Int($0) }
  guard parts.first == 0, !parts.contains(where: { $0 == nil }) else { fail("no_element", id) }
  var current = AXUIElementCreateApplication(pid)
  for index in parts.dropFirst() {
    let list = children(current)
    guard let index, index < list.count else { fail("no_element", id) }
    current = list[index]
  }
  return current
}

func elementAt(pid: pid_t, _ point: CGPoint) -> AXUIElement? {
  var found: AXUIElement?
  return AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid), Float(point.x), Float(point.y), &found) == .success ? found : nil
}

func actions(_ element: AXUIElement) -> [String] {
  var names: CFArray?
  return AXUIElementCopyActionNames(element, &names) == .success ? (names as? [String]) ?? [] : []
}

// --- Events ---------------------------------------------------------------------------------

let source = CGEventSource(stateID: .hidSystemState)

func post(_ event: CGEvent?, _ pid: pid_t) {
  guard let event else { fail("event") }
  event.postToPid(pid)
  usleep(12_000)
}

/// A mouse event names the window it is for; without it an app drops a click its window did not see under the cursor.
func aimed(_ event: CGEvent?, _ window: Int64?) -> CGEvent? {
  guard let event, let window else { return event }
  event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: window)
  event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: window)
  return event
}

func click(pid: pid_t, at point: CGPoint, kind: String, window: Int64?) {
  let right = kind == "right"
  let down: CGEventType = right ? .rightMouseDown : .leftMouseDown, up: CGEventType = right ? .rightMouseUp : .leftMouseUp
  let button: CGMouseButton = right ? .right : .left
  post(aimed(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: button), window), pid)
  let count = kind == "double" ? 2 : 1
  for click in 1...count {
    let press = CGEvent(mouseEventSource: source, mouseType: down, mouseCursorPosition: point, mouseButton: button)
    press?.setIntegerValueField(.mouseEventClickState, value: Int64(click))
    post(aimed(press, window), pid)
    let release = CGEvent(mouseEventSource: source, mouseType: up, mouseCursorPosition: point, mouseButton: button)
    release?.setIntegerValueField(.mouseEventClickState, value: Int64(click))
    post(aimed(release, window), pid)
  }
}

func type(pid: pid_t, _ string: String) {
  for character in string {
    let units = Array(String(character).utf16)
    for down in [true, false] {
      let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
      event?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      post(event, pid)
    }
  }
}

let keyCodes: [String: CGKeyCode] = [
  "return": 36, "enter": 76, "tab": 48, "space": 49, "delete": 51, "backspace": 51, "forwarddelete": 117, "escape": 53, "esc": 53,
  "left": 123, "right": 124, "down": 125, "up": 126, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
  "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
  "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "9": 25, "7": 26, "8": 28, "0": 29, "o": 31, "u": 32,
  "i": 34, "p": 35, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46, "=": 24, "-": 27, ",": 43, ".": 47, "/": 44,
]

func key(pid: pid_t, _ combo: String) {
  var flags: CGEventFlags = []
  var code: CGKeyCode?
  for part in combo.lowercased().split(separator: "+").map(String.init) {
    switch part {
    case "cmd", "command": flags.insert(.maskCommand)
    case "shift": flags.insert(.maskShift)
    case "alt", "option", "opt": flags.insert(.maskAlternate)
    case "ctrl", "control": flags.insert(.maskControl)
    default:
      guard code == nil, let found = keyCodes[part] else { fail("unknown_key", combo) }
      code = found
    }
  }
  guard let code else { fail("unknown_key", combo) }
  for down in [true, false] {
    let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
    event?.flags = flags
    post(event, pid)
  }
}

// --- Commands -------------------------------------------------------------------------------

/// Starts argv as its own responsible process (responsibility_spawnattrs_setdisclaim, as Chrome and terminals do):
/// macOS privacy checks then ask about the program itself, never about Orqestria, which started it.
func runAsOwn(_ argv: [String]) -> Never {
  typealias SetDisclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
  guard !argv.isEmpty else { fail("usage", "own") }
  guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") else { fail("no_disclaim") }
  var attributes: posix_spawnattr_t? = nil
  posix_spawnattr_init(&attributes)
  guard unsafeBitCast(symbol, to: SetDisclaim.self)(&attributes, 1) == 0 else { fail("no_disclaim") }
  var child: pid_t = 0
  let cArgs = argv.map { strdup($0) } + [nil]
  let started = posix_spawnp(&child, argv[0], nil, &attributes, cArgs, environ)
  guard started == 0 else { fail("spawn", "\(argv[0]): \(String(cString: strerror(started)))") }
  ownChild = child
  // Orqestria stops the whole process group; a stop sent to this helper alone reaches the program too.
  for sig in [SIGTERM, SIGINT, SIGHUP] { signal(sig) { received in kill(ownChild, received) } }
  var status: Int32 = 0
  while waitpid(child, &status, 0) == -1 && errno == EINTR {}
  let signaled = status & 0x7f
  exit(signaled == 0 ? (status >> 8) & 0xff : 128 + signaled)
}

var ownChild: pid_t = 0

switch command {
case "own":
  runAsOwn(Array(args.dropFirst()))

case "access":
  emit(access(prompt: args.dropFirst().contains("--prompt")))
case "windows":
  let pids = Set(args.dropFirst().compactMap { Int32($0) }.filter { $0 > 0 })
  emit(["windows": windows(of: pids)])
case "tree":
  let pid = pidArg(1)
  guard AXIsProcessTrusted() else { fail("no_accessibility") }
  let limit = args.count > 2 ? max(1, min(2000, Int(args[2]) ?? 400)) : 400
  emit(["nodes": tree(pid: pid, maxNodes: limit)])
case "press":
  let pid = pidArg(1)
  guard AXIsProcessTrusted() else { fail("no_accessibility") }
  guard args.count > 2 else { fail("usage", "id") }
  let result = AXUIElementPerformAction(element(pid: pid, id: args[2]), kAXPressAction as CFString)
  guard result == .success else { fail("press_failed", String(result.rawValue)) }
  emit(["ok": true])
case "click":
  let pid = pidArg(1)
  guard AXIsProcessTrusted() else { fail("no_accessibility") }
  let kind = args.count > 4 ? args[4] : "left"
  guard ["left", "right", "double"].contains(kind) else { fail("usage", "kind") }
  let point = CGPoint(x: numberArg(2), y: numberArg(3))
  // A plain click on a control the app exposes is pressed through accessibility, which reaches a
  // window in the background too; anything else (a game's canvas) gets real mouse events.
  if kind == "left", let hit = elementAt(pid: pid, point), actions(hit).contains(kAXPressAction as String),
     AXUIElementPerformAction(hit, kAXPressAction as CFString) == .success {
    emit(["ok": true, "via": "press", "role": text(hit, kAXRoleAttribute) ?? ""])
  }
  let focus = args.contains("--focus")
  if focus { NSRunningApplication(processIdentifier: pid)?.activate(options: []); usleep(150_000) }
  click(pid: pid, at: point, kind: kind, window: windowArg())
  emit(["ok": true, "via": "events"])
case "scroll":
  let pid = pidArg(1)
  guard AXIsProcessTrusted() else { fail("no_accessibility") }
  let point = CGPoint(x: numberArg(2), y: numberArg(3))
  post(aimed(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left), windowArg()), pid)
  post(aimed(CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 1, wheel1: Int32(-numberArg(4)), wheel2: 0, wheel3: 0), windowArg()), pid)
  emit(["ok": true])
case "type":
  let pid = pidArg(1)
  guard AXIsProcessTrusted() else { fail("no_accessibility") }
  guard args.count > 2 else { fail("usage", "text") }
  type(pid: pid, args[2])
  emit(["ok": true])
case "focus":
  let pid = pidArg(1)
  guard let app = NSRunningApplication(processIdentifier: pid) else { fail("no_process", String(pid)) }
  app.activate(options: [])
  usleep(150_000)
  emit(["ok": true])
case "key":
  let pid = pidArg(1)
  guard AXIsProcessTrusted() else { fail("no_accessibility") }
  guard args.count > 2 else { fail("usage", "combo") }
  key(pid: pid, args[2])
  emit(["ok": true])
default:
  fail("usage", command)
}
