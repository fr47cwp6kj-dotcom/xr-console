import Cocoa
import WebKit

let CONSOLE_BASE_URL = ProcessInfo.processInfo.environment["XR_CONSOLE_URL"] ?? "http://127.0.0.1:3847"

enum PetMood: String {
    case calm
    case happy
    case thinking
    case warn
}

final class PetOrbView: NSView {
    var mood: PetMood = .calm {
        didSet { needsDisplay = true }
    }
    var onTap: (() -> Void)?
    var onRightClick: ((NSEvent) -> Void)?

    private var phase: CGFloat = 0
    private var blinkProgress: CGFloat = 0
    private var blinkTick: Int = 0
    private var animTimer: Timer?
    private var dragStartScreen: NSPoint = .zero
    private var windowStartOrigin: NSPoint = .zero
    private var didDrag: Bool = false

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        startAnimation()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func startAnimation() {
        animTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
            guard let self = self else { return }
            self.phase += 0.08
            self.blinkTick += 1
            let mod = self.blinkTick % 140
            if mod == 135 || mod == 137 {
                self.blinkProgress = 0.55
            } else if mod == 136 {
                self.blinkProgress = 1.0
            } else {
                self.blinkProgress = 0
            }
            self.needsDisplay = true
        }
    }

    private var isDarkMode: Bool {
        effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.clear(bounds)

        let floatOffset = sin(phase) * (mood == .happy ? 4.2 : 2.2)
        let cx = bounds.midX
        let cy = bounds.midY + floatOffset

        // 柔和外光晕
        let auraColor: NSColor
        switch mood {
        case .calm:
            auraColor = NSColor.systemBlue.withAlphaComponent(isDarkMode ? 0.28 : 0.18)
        case .happy:
            auraColor = NSColor.systemGreen.withAlphaComponent(isDarkMode ? 0.34 : 0.24)
        case .thinking:
            let pulse = 0.22 + 0.16 * (0.5 + 0.5 * sin(phase * 2.4))
            auraColor = NSColor.systemBlue.withAlphaComponent(pulse)
        case .warn:
            auraColor = NSColor.systemRed.withAlphaComponent(isDarkMode ? 0.35 : 0.25)
        }

        let auraRadius: CGFloat = 31
        ctx.setFillColor(auraColor.cgColor)
        ctx.fillEllipse(in: CGRect(x: cx - auraRadius, y: cy - auraRadius, width: auraRadius * 2, height: auraRadius * 2))

        // 立体小光团主体
        let orbRadius: CGFloat = 24.5
        let orbRect = CGRect(x: cx - orbRadius, y: cy - orbRadius, width: orbRadius * 2, height: orbRadius * 2)
        ctx.saveGState()
        ctx.addEllipse(in: orbRect)
        ctx.clip()

        let colors: [CGColor] = isDarkMode
            ? [
                NSColor(calibratedWhite: 0.26, alpha: 1).cgColor,
                NSColor(calibratedWhite: 0.14, alpha: 1).cgColor,
                NSColor(calibratedWhite: 0.08, alpha: 1).cgColor
              ]
            : [
                NSColor(calibratedWhite: 1.0, alpha: 1).cgColor,
                NSColor(calibratedWhite: 0.95, alpha: 1).cgColor,
                NSColor(calibratedWhite: 0.87, alpha: 1).cgColor
              ]
        if let grad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors as CFArray, locations: [0, 0.55, 1]) {
            ctx.drawRadialGradient(
                grad,
                startCenter: CGPoint(x: cx - 8, y: cy + 9),
                startRadius: 2,
                endCenter: CGPoint(x: cx, y: cy),
                endRadius: orbRadius + 2,
                options: [.drawsAfterEndLocation]
            )
        }
        ctx.restoreGState()

        // 极细高光描边
        ctx.setStrokeColor((isDarkMode ? NSColor.white.withAlphaComponent(0.14) : NSColor.black.withAlphaComponent(0.08)).cgColor)
        ctx.setLineWidth(1.0)
        ctx.strokeEllipse(in: orbRect.insetBy(dx: 0.5, dy: 0.5))

        // 眼睛
        let eyeColor = isDarkMode ? NSColor(calibratedWhite: 0.96, alpha: 1) : NSColor(calibratedWhite: 0.12, alpha: 1)
        if mood == .happy {
            ctx.setStrokeColor(eyeColor.cgColor)
            ctx.setLineWidth(2.4)
            ctx.setLineCap(.round)
            for dx in [-8.0, 8.0] as [CGFloat] {
                ctx.beginPath()
                ctx.move(to: CGPoint(x: cx + dx - 3.6, y: cy - 0.5))
                ctx.addQuadCurve(to: CGPoint(x: cx + dx + 3.6, y: cy - 0.5), control: CGPoint(x: cx + dx, y: cy + 4.8))
                ctx.strokePath()
            }
        } else {
            ctx.setFillColor(eyeColor.cgColor)
            let eyeH = max(1.0, 6.8 * (1.0 - blinkProgress))
            let eyeW: CGFloat = 5.0
            for dx in [-7.8, 7.8] as [CGFloat] {
                let er = CGRect(x: cx + dx - eyeW / 2, y: cy + 1.0 - eyeH / 2, width: eyeW, height: eyeH)
                ctx.fillEllipse(in: er)
            }
        }
    }

    override func mouseDown(with event: NSEvent) {
        dragStartScreen = NSEvent.mouseLocation
        windowStartOrigin = window?.frame.origin ?? .zero
        didDrag = false
    }

    override func mouseDragged(with event: NSEvent) {
        guard let win = window else { return }
        let cur = NSEvent.mouseLocation
        let dx = cur.x - dragStartScreen.x
        let dy = cur.y - dragStartScreen.y
        if hypot(dx, dy) > 4 {
            didDrag = true
            win.setFrameOrigin(NSPoint(x: windowStartOrigin.x + dx, y: windowStartOrigin.y + dy))
        }
    }

    override func mouseUp(with event: NSEvent) {
        if !didDrag {
            onTap?()
        }
    }

    override func rightMouseDown(with event: NSEvent) {
        onRightClick?(event)
    }
}

final class ButlerPopoverController: NSViewController, WKScriptMessageHandler, WKNavigationDelegate {
    var onMoodChange: ((PetMood) -> Void)?
    var onOpenWeb: (() -> Void)?
    var onClosePopover: (() -> Void)?
    private var webView: WKWebView!
    private var isLoaded: Bool = false

    override func loadView() {
        let effect = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: 356, height: 390))
        effect.material = .popover
        effect.blendingMode = .behindWindow
        effect.state = .active

        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "petMood")
        config.userContentController.add(self, name: "openWeb")
        config.userContentController.add(self, name: "closePopover")

        webView = WKWebView(frame: effect.bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.setValue(false, forKey: "drawsBackground")
        webView.navigationDelegate = self

        effect.addSubview(webView)
        self.view = effect
        reloadChat()
    }

    func ensureLoaded() {
        if !isLoaded || webView.url == nil {
            reloadChat()
        }
    }

    func focusInput() {
        view.window?.makeKeyAndOrderFront(nil)
        view.window?.makeFirstResponder(webView)
        webView.evaluateJavaScript("document.getElementById('input')?.focus()", completionHandler: nil)
    }

    func reloadChat() {
        isLoaded = false
        if let url = URL(string: "\(CONSOLE_BASE_URL)/pet.html?v=\(Int(Date().timeIntervalSince1970))") {
            let req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 10)
            webView.load(req)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoaded = true
        focusInput()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        isLoaded = false
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
            self?.ensureLoaded()
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        isLoaded = false
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "petMood", let raw = message.body as? String, let m = PetMood(rawValue: raw) {
            onMoodChange?(m)
        } else if message.name == "openWeb" {
            onOpenWeb?()
        } else if message.name == "closePopover" {
            onClosePopover?()
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var petWindow: NSPanel!
    private var orbView: PetOrbView!
    private var popover: NSPopover!
    private var popoverVC: ButlerPopoverController!
    private var statusItem: NSStatusItem!
    private var pollTimer: Timer?
    private var moodResetTimer: Timer?
    private var ambientWarn: Bool = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()
        setupPetWindow()
        setupPopover()
        setupStatusBar()
        startPollingStatus()
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "退出 AI管家宠物", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }

    private func defaultBottomRightOrigin() -> NSPoint {
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        return NSPoint(x: screen.maxX - 96, y: screen.minY + 28)
    }

    private func setupPetWindow() {
        let size: CGFloat = 76
        let origin = defaultBottomRightOrigin()
        let rect = NSRect(x: origin.x, y: origin.y, width: size, height: size)

        petWindow = NSPanel(
            contentRect: rect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        petWindow.isOpaque = false
        petWindow.backgroundColor = .clear
        petWindow.hasShadow = false
        petWindow.level = .floating
        petWindow.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        petWindow.isMovableByWindowBackground = false

        orbView = PetOrbView(frame: NSRect(x: 0, y: 0, width: size, height: size))
        orbView.onTap = { [weak self] in self?.togglePopover() }
        orbView.onRightClick = { [weak self] event in self?.showContextMenu(event: event) }
        petWindow.contentView = orbView
        petWindow.orderFrontRegardless()
    }

    private func setupPopover() {
        popoverVC = ButlerPopoverController()
        popoverVC.onMoodChange = { [weak self] mood in
            self?.setTemporaryMood(mood)
        }
        popoverVC.onOpenWeb = { [weak self] in
            self?.openFullWorkbench()
        }
        popoverVC.onClosePopover = { [weak self] in
            self?.popover.performClose(nil)
        }

        popover = NSPopover()
        popover.contentSize = NSSize(width: 356, height: 390)
        popover.behavior = .transient
        popover.animates = true
        popover.contentViewController = popoverVC
    }

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let btn = statusItem.button {
            btn.title = "●"
            btn.toolTip = "AI 管家宠物"
        }
        statusItem.menu = buildMenu()
    }

    private func buildMenu() -> NSMenu {
        let menu = NSMenu()
        menu.addItem(withTitle: "唤醒 AI 管家", action: #selector(togglePopover), keyEquivalent: "")
        menu.addItem(withTitle: "刷新管家界面", action: #selector(refreshPopover), keyEquivalent: "")
        menu.addItem(withTitle: "打开完整工作台", action: #selector(openFullWorkbench), keyEquivalent: "")
        menu.addItem(withTitle: "回到右下角", action: #selector(resetPosition), keyEquivalent: "")
        menu.addItem(NSMenuItem.separator())
        menu.addItem(withTitle: "退出桌面宠物", action: #selector(quitApp), keyEquivalent: "q")
        menu.items.forEach { $0.target = self }
        return menu
    }

    private func showContextMenu(event: NSEvent) {
        NSMenu.popUpContextMenu(buildMenu(), with: event, for: orbView)
    }

    @objc private func togglePopover() {
        if popover.isShown {
            popover.performClose(nil)
        } else {
            NSApp.activate(ignoringOtherApps: true)
            popover.show(relativeTo: orbView.bounds, of: orbView, preferredEdge: .maxY)
            popoverVC.ensureLoaded()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                self?.popoverVC.focusInput()
            }
        }
    }

    @objc private func refreshPopover() {
        popoverVC.reloadChat()
    }

    @objc private func openFullWorkbench() {
        if let url = URL(string: CONSOLE_BASE_URL) {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func resetPosition() {
        petWindow.setFrameOrigin(defaultBottomRightOrigin())
        petWindow.orderFrontRegardless()
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }

    private func setTemporaryMood(_ mood: PetMood) {
        moodResetTimer?.invalidate()
        orbView.mood = mood
        if mood != .thinking {
            moodResetTimer = Timer.scheduledTimer(withTimeInterval: 2.6, repeats: false) { [weak self] _ in
                guard let self = self else { return }
                self.orbView.mood = self.ambientWarn ? .warn : .calm
            }
        }
    }

    private func startPollingStatus() {
        pollOnce()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { [weak self] _ in
            self?.pollOnce()
        }
    }

    private func pollOnce() {
        guard let url = URL(string: "\(CONSOLE_BASE_URL)/api/bootstrap") else { return }
        URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let self = self,
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }

            var warn = false
            if let tel = json["telemetry"] as? [String: Any],
               let syno = tel["synology"] as? [String: Any],
               let err = syno["error"] as? String, !err.isEmpty {
                warn = true
            }
            if let quotas = json["quotas"] as? [[String: Any]] {
                for q in quotas {
                    var pct: Int? = q["remainingPct"] as? Int
                    if let wins = q["windows"] as? [[String: Any]] {
                        let fiveH = wins.compactMap { w -> Int? in
                            guard let lbl = w["label"] as? String,
                                  let p = w["remainingPct"] as? Int,
                                  lbl.contains("5") || lbl.contains("当前用量") || lbl.contains("主额度") else { return nil }
                            return p
                        }
                        if let m = fiveH.min() { pct = m }
                    }
                    if let p = pct, p <= 15 {
                        warn = true
                    }
                }
            }

            DispatchQueue.main.async {
                self.ambientWarn = warn
                if self.orbView.mood == .calm || self.orbView.mood == .warn {
                    self.orbView.mood = warn ? .warn : .calm
                }
            }
        }.resume()
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
