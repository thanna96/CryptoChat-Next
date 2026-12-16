import JavaScriptCore
import UIKit

#if !targetEnvironment(simulator)
  #error("The synthetic expiry probe only runs in an iOS simulator.")
#endif

@main
final class Probe: UIResponder, UIApplicationDelegate {
  func application(
    _ application: UIApplication, configurationForConnecting session: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    let config = UISceneConfiguration(name: nil, sessionRole: session.role)
    config.delegateClass = Scene.self
    return config
  }
}

private typealias Record = [String: Any]

final class Scene: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  private let context = JSContext()!
  private let preview = UILabel()
  private let body = UILabel()
  private let files = FileManager.default
  private var active = false
  private var sequence = 0
  private var signals: [String] = []
  private let cover = Bundle.main.bundleIdentifier!.hasSuffix(".cover")

  private func url(_ name: String) -> URL { URL.documentsDirectory.appending(path: name) }

  private func load(_ name: String) throws -> Record? {
    guard files.fileExists(atPath: url(name).path) else { return nil }
    return try JSONSerialization.jsonObject(with: Data(contentsOf: url(name))) as? Record
  }

  private func save(_ name: String, _ value: Record) throws {
    try JSONSerialization.data(withJSONObject: value).write(to: url(name), options: .atomic)
  }

  func scene(
    _ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions
  ) {
    let window = UIWindow(windowScene: scene as! UIWindowScene)
    let controller = UIViewController()
    window.rootViewController = controller
    self.window = window
    controller.view.backgroundColor = .systemBackground
    window.makeKeyAndVisible()
    if cover { return }

    preview.frame = CGRect(x: 24, y: 128, width: 340, height: 48)
    body.frame = CGRect(x: 24, y: 200, width: 340, height: 48)
    controller.view.addSubview(preview)
    controller.view.addSubview(body)
    let policy = Bundle.main.url(forResource: "policy", withExtension: "js")!
    context.evaluateScript(try! String(contentsOf: policy, encoding: .utf8))
    Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.tick() }
    }
  }

  private var blank: Bool { (body.text ?? "").isEmpty && (preview.text ?? "").isEmpty }

  private func conceal(_ signal: String) {
    if cover { return }
    active = false
    body.text = nil
    preview.text = nil
    signals.append(signal)
    try! save(
      "report",
      [
        "seq": sequence, "phase": signal, "blank": blank, "signals": signals,
      ])
  }

  func sceneWillResignActive(_ scene: UIScene) { conceal("inactive") }
  func sceneDidEnterBackground(_ scene: UIScene) { conceal("background") }

  func sceneWillEnterForeground(_ scene: UIScene) {
    if !cover {
      precondition(blank)
      signals.append("foreground")
    }
  }

  func sceneDidBecomeActive(_ scene: UIScene) {
    if cover { return }
    precondition(blank)
    signals.append("active")
    active = true
    tick()
  }

  private func apply(_ input: Record, phase: String) throws -> Record {
    var records: Record = [:]
    for key in ["guard", "copy"] { records[key] = try load(key) }
    let value = context.objectForKeyedSubscript("advance")!.call(withArguments: [
      records, input, phase,
    ])
    let result = value!.toDictionary() as! Record
    let next = result["records"] as! Record
    try save("guard", next["guard"] as! Record)
    if let copy = next["copy"] as? Record {
      try save("copy", copy)
    } else if records["copy"] != nil {
      try files.removeItem(at: url("copy"))
    }
    return result
  }

  private func tick() {
    guard active, window?.windowScene?.activationState == .foregroundActive,
      window?.isKeyWindow == true, files.fileExists(atPath: url("clock").path)
    else { return }
    do {
      let firstBlank = blank
      let input = try load("clock")!
      try files.removeItem(at: url("clock"))
      sequence = input["seq"] as! Int
      let prepared = try apply(input, phase: "prepare")
      let copy = (prepared["records"] as! Record)["copy"] as? Record
      body.isHidden = input["view"] as? String == "list" || input["obscured"] as? Bool == true
      body.text = body.isHidden ? nil : copy?["body"] as? String
      preview.text = copy?["preview"] as? String
      window!.layoutIfNeeded()
      let visible = body.text != nil && !body.isHidden && body.window === window
        && window!.bounds.intersects(body.convert(body.bounds, to: window))
      let result = try apply(input, phase: visible ? "visible" : "hidden")
      var report: Record = [
        "phase": "active", "seq": sequence, "signals": signals, "firstBlank": firstBlank,
        "body": body.text ?? "", "preview": preview.text ?? "", "events": result["events"]!,
      ]
      report["deadline"] = result["deadline"]
      try save("report", report)
      signals.removeAll()
    } catch {
      try? save("report", ["phase": "error"])
    }
  }
}
