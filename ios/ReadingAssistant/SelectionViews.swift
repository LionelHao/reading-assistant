import SwiftUI
import UIKit
import PDFKit

struct SourceJump {
    let id = UUID()
    let passage: Passage
}

struct TextPageView: UIViewRepresentable {
    let text: String
    let page: Int
    let kind: Passage.Kind
    let jump: SourceJump?
    var passages: [Passage] = []
    var onOpenMark: (Passage) -> Void = { _ in }
    let onSelect: (Passage?) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isSelectable = true
        view.alwaysBounceVertical = true
        view.textContainerInset = UIEdgeInsets(top: 26, left: 20, bottom: 34, right: 20)
        view.backgroundColor = .clear
        view.adjustsFontForContentSizeCategory = true
        view.delegate = context.coordinator
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.open(_:)))
        tap.cancelsTouchesInView = false
        view.addGestureRecognizer(tap)
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        let coordinator = context.coordinator
        coordinator.parent = self
        coordinator.updating = true
        defer { coordinator.updating = false }
        let descriptor = UIFontDescriptor.preferredFontDescriptor(withTextStyle: .body, compatibleWith: view.traitCollection)
        let size = descriptor.pointSize * 1.1
        let font = BookPaper.regular.flatMap { UIFont(name: $0, size: size) }
            ?? UIFont(descriptor: descriptor.withDesign(.serif) ?? descriptor, size: size)
        let newPage = coordinator.page != page || view.text != text
        let restyle = newPage || coordinator.fontSize != font.pointSize
        if restyle {
            let previous = view.selectedRange
            let style = NSMutableParagraphStyle()
            style.lineSpacing = font.pointSize * 0.33
            style.paragraphSpacing = font.pointSize * 0.3
            view.attributedText = NSAttributedString(string: text, attributes: [
                .font: font, .foregroundColor: ReadingStyle.typeColor, .paragraphStyle: style
            ])
            coordinator.fontSize = font.pointSize
            if !newPage { view.selectedRange = previous }
        }
        if newPage {
            view.selectedRange = NSRange(location: 0, length: 0)
            view.setContentOffset(.zero, animated: false)
            coordinator.page = page
        }
        var ranges = passages.filter { $0.kind == kind }.flatMap(\.spans)
            .filter { $0.page == page && $0.fits(view.textStorage.length) }.map(\.range)
        let destination = jump?.passage.kind == kind ? jump?.passage.spans.first(where: {
            $0.page == page && $0.fits(view.textStorage.length)
        }) : nil
        if let range = destination?.range, !ranges.contains(range) { ranges.append(range) }
        if restyle || coordinator.highlightedRanges != ranges || coordinator.inks != passages.map(\.highlightHex) {
            coordinator.inks = passages.map(\.highlightHex)
            view.textStorage.removeAttribute(.backgroundColor, range: NSRange(location: 0, length: view.textStorage.length))
            for range in ranges {
                let hex = passages.first { $0.spans.contains(.init(page: page, range: range)) }?.highlightHex
                view.textStorage.addAttribute(.backgroundColor, value: HighlightColor.ink(hex), range: range)
            }
            coordinator.highlightedRanges = ranges
        }
        if let span = destination, restyle || jump?.id != coordinator.lastJump {
            view.selectedRange = span.range
            view.scrollRangeToVisible(span.range)
        } else if jump == nil, coordinator.lastJump != nil {
            view.selectedRange = NSRange(location: view.selectedRange.location, length: 0)
        }
        coordinator.lastJump = jump?.id
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: TextPageView
        var updating = false
        var fontSize: CGFloat = 0
        var page: Int?
        var highlightedRanges: [NSRange] = []
        var inks: [String?] = []
        @objc func open(_ sender: UITapGestureRecognizer) {
            guard let view = sender.view as? UITextView,
                  let position = view.closestPosition(to: sender.location(in: view)) else { return }
            let positionIndex = view.offset(from: view.beginningOfDocument, to: position)
            if let mark = parent.passages.first(where: { mark in
                mark.kind == parent.kind && mark.spans.contains { span in
                    span.page == parent.page && NSLocationInRange(positionIndex, span.range)
                }
            }) { parent.onOpenMark(mark) }
        }
        var lastJump: UUID?
        init(_ parent: TextPageView) { self.parent = parent }
        func textViewDidChangeSelection(_ textView: UITextView) {
            guard !updating else { return }
            let range = textView.selectedRange
            let content = (textView.text ?? "") as NSString
            guard range.length > 0, NSMaxRange(range) <= content.length else { parent.onSelect(nil); return }
            var passage = Passage(kind: parent.kind, spans: [.init(page: parent.page, range: range)],
                                  quote: content.substring(with: range))
            passage.includeNeighbors(firstText: content as String, lastText: content as String)
            parent.onSelect(passage)
        }
    }
}

extension Passage.Span {
    func fits(_ length: Int) -> Bool {
        range.location >= 0 && range.location <= length && range.length > 0 && range.length <= length - range.location
    }
}

extension Passage {
    static func regions(of selection: PDFSelection, in document: PDFDocument) -> [Region] {
        selection.selectionsByLine().flatMap { line in
            line.pages.compactMap { page -> Region? in
                let index = document.index(for: page)
                let bounds = line.bounds(for: page).intersection(page.bounds(for: .cropBox))
                guard index != NSNotFound, !bounds.isNull, !bounds.isEmpty else { return nil }
                return Region(page: index, bounds: bounds)
            }
        }
    }

    func pdfSelection(in document: PDFDocument) -> PDFSelection {
        let combined = PDFSelection(document: document)
        for span in spans {
            if span.page >= 0, span.page < document.pageCount, let page = document.page(at: span.page), span.fits(page.numberOfCharacters),
               let part = page.selection(for: span.range) { combined.add(part) }
        }
        return combined
    }
}

final class ReaderPDFView: PDFView {
    var didLayout: (() -> Void)?
    override func layoutSubviews() {
        super.layoutSubviews()
        didLayout?()
    }
}

struct PDFReaderView: UIViewRepresentable {
    let document: PDFDocument
    let page: Int
    let jump: SourceJump?
    var singlePage = false
    var paired = false
    var zoom: CGFloat = 1
    var motion = "none"
    var selectionReset = 0
    var navigationEnabled = true
    var passages: [Passage] = []
    var onOpenMark: (Passage) -> Void = { _ in }
    var onEdgeTurn: (Int) -> Void = { _ in }
    let onSelect: (Passage?) -> Void
    let onPage: (Int) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> ReaderPDFView {
        let view = ReaderPDFView()
        view.displayMode = paired ? .twoUp : singlePage ? .singlePage : .singlePageContinuous
        view.displaysAsBook = false
        view.displayDirection = singlePage || paired ? .horizontal : .vertical
        view.backgroundColor = ReadingStyle.desk
        view.autoScales = true
        let coordinator = context.coordinator
        let tap = UITapGestureRecognizer(target: coordinator, action: #selector(Coordinator.tappedMark(_:)))
        tap.delegate = coordinator
        tap.cancelsTouchesInView = false
        view.addGestureRecognizer(tap)
        let monitor = UILongPressGestureRecognizer(target: coordinator, action: #selector(Coordinator.track(_:)))
        monitor.minimumPressDuration = 0
        monitor.delegate = coordinator
        monitor.cancelsTouchesInView = false
        monitor.delaysTouchesBegan = false
        monitor.delaysTouchesEnded = false
        view.addGestureRecognizer(monitor)
        for direction in [UISwipeGestureRecognizer.Direction.left, .right] {
            let swipe = UISwipeGestureRecognizer(target: coordinator, action: #selector(Coordinator.swipe(_:)))
            swipe.direction = direction
            swipe.delegate = coordinator
            swipe.cancelsTouchesInView = false
            view.addGestureRecognizer(swipe)
        }
        NotificationCenter.default.addObserver(coordinator, selector: #selector(Coordinator.selected(_:)),
                                               name: .PDFViewSelectionChanged, object: view)
        NotificationCenter.default.addObserver(coordinator, selector: #selector(Coordinator.moved(_:)),
                                               name: .PDFViewPageChanged, object: view)
        view.didLayout = { [weak view, weak coordinator] in
            if let view { coordinator?.afterLayout(view) }
        }
        return view
    }

    func updateUIView(_ view: ReaderPDFView, context: Context) {
        let coordinator = context.coordinator
        let old = coordinator.parent
        let resize = old.paired != paired || old.zoom != zoom
        let needsNavigation = resize || view.document !== document || old.page != page ||
            coordinator.parent.jump?.id != jump?.id
        let marksChanged = view.document !== document || coordinator.parent.passages != passages ||
            coordinator.parent.jump?.id != jump?.id
        let clearJump = coordinator.parent.jump != nil && jump == nil
        if old.selectionReset != selectionReset { coordinator.resetDrag() }
        coordinator.parent = self
        coordinator.updating = true
        if clearJump || old.selectionReset != selectionReset || old.page != page { view.clearSelection() }
        if old.paired != paired { view.displayMode = paired ? .twoUp : .singlePage }
        if old.page != page && !resize && jump == nil && motion != "none" && view.window != nil {
            coordinator.prepareTurn(view, forward: page > old.page)
        }
        if view.document !== document { view.document = document }
        if marksChanged { coordinator.applyHighlights(to: view) }
        coordinator.updating = false
        if !needsNavigation { return }
        coordinator.pending = true
        view.setNeedsLayout()
    }

    static func dismantleUIView(_ view: ReaderPDFView, coordinator: Coordinator) {
        view.didLayout = nil
        coordinator.clearAnnotations()
        coordinator.resetDrag()
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        private var annotations: [(PDFAnnotation, Passage)] = []
        private weak var overlay: UIView?
        private var forward = true
        private var previousSize: CGSize = .zero
        private var edgeTask: Task<Void, Never>?
        private var commit: Task<Void, Never>?
        private var pressed = false
        private var direction = 0
        private var locked = false
        private var crossed = false
        private var current: Passage?
        private var initial: Passage.Span?

        func resetDrag() {
            edgeTask?.cancel()
            commit?.cancel()
            pressed = false
            direction = 0
            locked = false
            crossed = false
            initial = nil
            current = nil
        }

        private func persistWhenReleased() {
            commit?.cancel()
            guard !pressed, let value = current else { return }
            let reset = parent.selectionReset
            commit = Task { @MainActor [weak self] in
                do { try await Task.sleep(for: .milliseconds(320)) } catch { return }
                guard let self, !self.pressed, self.parent.selectionReset == reset,
                      self.current == value else { return }
                self.resetDrag()
                self.parent.onSelect(value)
            }
        }

        @objc func track(_ recognizer: UILongPressGestureRecognizer) {
            guard let view = recognizer.view as? PDFView else { return }
            switch recognizer.state {
            case .began:
                pressed = true
                commit?.cancel()
            case .ended:
                edgeTask?.cancel()
                pressed = false
                direction = 0
                locked = false
                persistWhenReleased()
            case .cancelled, .failed:
                resetDrag()
            case .changed:
                guard pressed, let current, !pending, parent.navigationEnabled,
                      view.scaleFactor <= view.scaleFactorForSizeToFit * 1.02 else { return }
                let point = recognizer.location(in: view)
                let edge = min(34, max(23, view.bounds.width * 0.06))
                let step = point.x < edge ? -1 : point.x > view.bounds.width - edge ? 1 : 0
                if step == 0 {
                    edgeTask?.cancel()
                    direction = 0
                    locked = false
                    guard crossed, let start = initial, let leaf = view.page(for: point, nearest: false),
                          let raw = leaf.string as NSString? else { return }
                    let index = leaf.characterIndex(at: view.convert(point, to: leaf))
                    guard index >= 0, index < raw.length else { return }
                    let end = Passage.Span(page: parent.document.index(for: leaf), range: raw.rangeOfComposedCharacterSequence(at: index))
                    if let joined = ReaderLayout.pdfRange(from: start, through: end, document: parent.document) {
                        self.current = joined
                        let selection = joined.pdfSelection(in: parent.document)
                        selection.color = ReadingStyle.discussionHighlight
                        view.highlightedSelections = [selection]
                    }
                    return
                }
                guard !locked, direction != step, let start = initial ?? current.spans.first else { return }
                direction = step
                edgeTask?.cancel()
                edgeTask = Task { @MainActor [weak self, weak view] in
                    do { try await Task.sleep(for: .milliseconds(420)) } catch { return }
                    guard let self, let view, self.pressed, self.direction == step else { return }
                    let width = self.parent.paired ? 2 : 1
                    let next = self.parent.page + width * step
                    let document = self.parent.document
                    guard next >= start.page / width * width, next < document.pageCount,
                          let raw = document.page(at: next)?.string,
                          !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                    let last = step > 0 ? next - 1 : self.parent.page - 1
                    guard let leaf = document.page(at: last), let text = leaf.string as NSString?, text.length > 0 else { return }
                    let span = Passage.Span(page: last, range: text.rangeOfComposedCharacterSequence(at: text.length - 1))
                    guard let joined = ReaderLayout.pdfRange(from: start, through: span, document: document) else { return }
                    self.current = joined
                    self.initial = start
                    self.locked = true
                    self.crossed = true
                    view.clearSelection()
                    self.parent.onEdgeTurn(next)
                }
            default: break
            }
        }

        func prepareTurn(_ view: PDFView, forward: Bool) {
            overlay?.removeFromSuperview()
            guard let snapshot = view.snapshotView(afterScreenUpdates: false) else { return }
            self.forward = forward
            snapshot.frame = view.bounds
            snapshot.isUserInteractionEnabled = false
            view.addSubview(snapshot)
            overlay = snapshot
        }

        private func finishTurn(_ view: PDFView) {
            guard let sheet = overlay else { return }
            overlay = nil
            if parent.motion == "curl" {
                UIView.transition(with: view, duration: 0.42,
                                  options: forward ? .transitionCurlUp : .transitionCurlDown,
                                  animations: { sheet.removeFromSuperview() })
                return
            }
            let moving: UIView
            if !forward, let newPage = view.documentView?.snapshotView(afterScreenUpdates: true),
               let content = view.documentView {
                newPage.frame = content.convert(content.bounds, to: view)
                newPage.transform = CGAffineTransform(translationX: -view.bounds.width, y: 0)
                newPage.isUserInteractionEnabled = false
                view.addSubview(newPage)
                moving = newPage
            } else { moving = sheet }
            moving.layer.shadowColor = UIColor.black.cgColor
            moving.layer.shadowRadius = 9
            moving.layer.shadowOpacity = 0.15
            let target = moving === sheet ? CGAffineTransform(translationX: -view.bounds.width, y: 0) : .identity
            UIView.animate(withDuration: 0.3, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) {
                moving.transform = target
            } completion: { _ in
                moving.removeFromSuperview()
                sheet.removeFromSuperview()
            }
        }

        func clearAnnotations() {
            for (annotation, _) in annotations { annotation.page?.removeAnnotation(annotation) }
            annotations.removeAll()
        }
        var parent: PDFReaderView
        var pending = true
        var scheduled = false
        var updating = false
        init(_ parent: PDFReaderView) { self.parent = parent }
        deinit { NotificationCenter.default.removeObserver(self) }

        func applyHighlights(to view: PDFView) {
            var marked = parent.passages.filter { $0.kind == .pdf }
            if let jump = parent.jump?.passage, jump.kind == .pdf, !marked.contains(jump) { marked.append(jump) }
            clearAnnotations()
            view.highlightedSelections = marked.compactMap { passage in
                if let regions = passage.regions, !regions.isEmpty {
                    for region in regions {
                        guard region.page >= 0, region.page < parent.document.pageCount,
                              let page = parent.document.page(at: region.page) else { continue }
                        let box = region.bounds.intersection(page.bounds(for: .cropBox))
                        guard !box.isNull, !box.isEmpty else { continue }
                        let mark = PDFAnnotation(bounds: box, forType: .highlight, withProperties: nil)
                        mark.color = HighlightColor.ink(passage.highlightHex)
                        page.addAnnotation(mark)
                        annotations.append((mark, passage))
                    }
                    return nil
                }
                let selection = passage.pdfSelection(in: parent.document)
                guard !selection.pages.isEmpty else { return nil }
                selection.color = HighlightColor.ink(passage.highlightHex)
                return selection
            }
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool { true }

        private func navigate(_ view: PDFView, forward: Bool) {
            guard parent.singlePage, parent.navigationEnabled, !pending,
                  view.scaleFactor <= view.scaleFactorForSizeToFit * 1.02,
                  view.currentSelection?.string?.isEmpty != false else { return }
            let next = parent.page + (parent.paired ? 2 : 1) * (forward ? 1 : -1)
            if next >= 0, next < parent.document.pageCount { parent.onPage(next) }
        }

        @objc func swipe(_ swipe: UISwipeGestureRecognizer) {
            guard let view = swipe.view as? PDFView else { return }
            navigate(view, forward: swipe.direction == .left)
        }

        @objc func tappedMark(_ tap: UITapGestureRecognizer) {
            guard let view = tap.view as? PDFView else { return }
            let x = tap.location(in: view).x / max(1, view.bounds.width)
            func edgeTap() {
                if x < 0.16 || x > 0.84 { navigate(view, forward: x > 0.5) }
            }
            guard let page = view.page(for: tap.location(in: view), nearest: false) else { edgeTap(); return }
            let point = view.convert(tap.location(in: view), to: page)
            if let (_, hit) = annotations.first(where: { $0.0.page === page && $0.0.bounds.contains(point) }),
               parent.passages.contains(hit) { parent.onOpenMark(hit); return }
            let index = page.characterIndex(at: point)
            guard index >= 0, index < page.numberOfCharacters, page.characterBounds(at: index).contains(point) else { edgeTap(); return }
            let pageIndex = parent.document.index(for: page)
            if let hit = parent.passages.first(where: { passage in
                passage.kind == .pdf && passage.spans.contains {
                    $0.page == pageIndex && $0.fits(page.numberOfCharacters) && NSLocationInRange(index, $0.range)
                }
            }) { parent.onOpenMark(hit) } else { edgeTap() }
        }

        func afterLayout(_ view: ReaderPDFView) {
            if view.bounds.size != previousSize {
                previousSize = view.bounds.size
                pending = true
            }
            guard pending, !scheduled, view.window != nil, !view.bounds.isEmpty else { return }
            scheduled = true
            // PDFKit initially reports the cover while a newly presented sheet is laying out.
            // Apply the requested destination after layout, before accepting page-change notifications.
            DispatchQueue.main.async { [weak self, weak view] in
                guard let self, let view else { return }
                self.scheduled = false
                guard self.pending, let document = view.document,
                      let target = document.page(at: self.parent.page) else { return }
                self.updating = true
                defer { self.updating = false }
                view.layoutDocumentView()
                view.go(to: target)
                let fit = view.scaleFactorForSizeToFit
                if fit.isFinite, fit > 0 {
                    view.minScaleFactor = fit
                    view.maxScaleFactor = max(fit * 5, view.maxScaleFactor)
                    view.scaleFactor = fit * self.parent.zoom
                }
                if let passage = self.parent.jump?.passage, passage.kind == .pdf,
                   passage.page >= self.parent.page, passage.page <= self.parent.page + (self.parent.paired ? 1 : 0),
                   let page = document.page(at: passage.page) {
                    let selection = passage.pdfSelection(in: document)
                    if let region = passage.regions?.first(where: { $0.page == passage.page }) {
                        view.go(to: region.bounds, on: page)
                    } else if let first = selection.pages.first {
                        view.setCurrentSelection(selection, animate: false)
                        view.go(to: selection.bounds(for: first), on: first)
                    }
                }
                self.pending = false
                self.finishTurn(view)
            }
        }
        @objc func selected(_ note: Notification) {
            guard !updating, !crossed, !parent.singlePage || !pending else { return }
            guard let view = note.object as? PDFView, let selection = view.currentSelection,
                  let quote = selection.string, !quote.isEmpty else {
                if !pressed { resetDrag() }
                return
            }
            var spans: [Passage.Span] = []
            for page in selection.pages {
                let index = parent.document.index(for: page)
                for i in 0..<selection.numberOfTextRanges(on: page) {
                    spans.append(.init(page: index, range: selection.range(at: i, on: page)))
                }
            }
            guard !spans.isEmpty else { parent.onSelect(nil); return }
            var passage = Passage(kind: .pdf, spans: spans, quote: quote)
            passage.regions = Passage.regions(of: selection, in: parent.document)
            passage.includeNeighbors(firstText: selection.pages.first?.string ?? "",
                                     lastText: selection.pages.last?.string ?? "")
            if parent.singlePage {
                current = passage
                persistWhenReleased()
            } else { parent.onSelect(passage) }
        }
        @objc func moved(_ note: Notification) {
            guard !parent.singlePage, !updating, !pending, let view = note.object as? PDFView, let page = view.currentPage else { return }
            let index = parent.document.index(for: page)
            if index != NSNotFound, index != parent.page { parent.onPage(index) }
        }
    }
}
