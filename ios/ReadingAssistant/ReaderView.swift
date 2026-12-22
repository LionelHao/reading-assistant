import SwiftUI
import PDFKit
import CoreData

struct ReaderView: View {
    @ObservedObject var book: Book
    let initialReference: CloudReference?
    let initialMark: ReaderHighlight?
    @FetchRequest private var discussions: FetchedResults<Discussion>

    init(book: Book, initialReference: CloudReference? = nil, initialMark: ReaderHighlight? = nil) {
        self.initialMark = initialMark
        self.book = book
        self.initialReference = initialReference
        _discussions = FetchRequest(sortDescriptors: [SortDescriptor(\Discussion.created, order: .reverse)],
                                    predicate: NSPredicate(format: "bookID == %@", book.id as NSUUID))
    }

    @Environment(\.managedObjectContext) private var db
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduced
    @AppStorage("reader.layout") private var layout = "auto"
    @AppStorage("reader.motion") private var motion = "slide"
    @AppStorage("reader.font") private var font = UIDevice.current.userInterfaceIdiom == .pad ? 20 : 19
    @State private var zoom = 1.0
    @State private var pdfColumns = 1
    @State private var standaloneMarks: [String: Passage] = [:]
    @State private var epub: EpubSnapshot?
    @State private var chapters: [EpubSnapshot.Chapter] = []
    @State private var articleHTML: String?
    @State private var originalURL: URL?
    @State private var sections: [String] = []
    @State private var sectionStarts: [Int] = []
    @State private var leaves: [FlowLeaf] = []
    @State private var request: FlowRequest?
    @State private var page = 0
    @State private var offset = 0
    @State private var document: PDFDocument?
    @StateObject private var highlights = ReaderHighlights()
    @State private var localTools: ReaderHighlight?
    @State private var legacyHit: Passage?
    @State private var dock: HighlightDock?
    @State private var nextHighlights: (String, ReaderHighlight?)?
    @State private var localList = false
    @State private var manualMark: ReaderHighlight?
    @State private var ocrTask: Task<Void, Never>?
    @State private var preview: ReaderHighlight?
    @State private var canExtend = false
    @State private var extending: Passage?
    @State private var resetSelection = 0
    @State private var jump: SourceJump?
    @State private var recognized: String?
    @State private var recognizing = false
    @State private var tool: Tool?
    @State private var pane: Pane?
    @State private var localHistory = false
    @State private var sharedMarks: [String: Passage] = [:]
    @State private var expanded = false
    @State private var error: String?
    @State private var loaded = false

    enum Pane {
        case question(Passage), history, discussion(Discussion)
        case highlights(HighlightLaunch)
        case sharedHistory(SharedDiscussion)
        case sharedChat(SharedDiscussion, String?, Passage?)
    }
    enum Tool: String, Identifiable {
        case settings = "阅读设置", index = "目录", grid = "多页浏览"
        var id: String { rawValue }
    }

    private var count: Int { document?.pageCount ?? leaves.count }
    private var animation: String { reduced ? "none" : motion }
    private var hasSelection: Bool { extending != nil }
    private func passages(_ item: ReaderHighlight, flow prepared: FlowText? = nil) -> [Passage] {
        guard item.active, item.sourceId == highlights.source else { return [] }
        let flow = prepared ?? FlowText(sections: sections)
        let hits = item.parts.compactMap { part -> Passage? in
            if item.kind == "ocr", let page = part.page {
                return Passage(kind: .recognized,
                               spans: [.init(page: page - 1, range: NSRange(location: part.start, length: part.end - part.start))],
                               quote: part.text)
            }
            return part.locate(flow: flow, pdf: document)
        }
        guard hits.count == item.parts.count else { return [] }
        return hits.map { value in
            var ink = value
            ink.highlightID = item.id
            ink.highlightHex = highlights.color(item)
            return ink
        }
    }
    private var availableMarks: [Passage] {
        let flow = FlowText(sections: sections)
        var marks = highlights.items.filter { $0.kind == "book" || $0.kind == "ocr" }
            .flatMap { passages($0, flow: flow) }
        for legacy in discussions.compactMap(\.passage) where !marks.contains(where: { $0.spans == legacy.spans }) {
            marks.append(legacy)
        }
        for passage in Array(sharedMarks.values) + Array(standaloneMarks.values) where !marks.contains(where: { $0.spans == passage.spans }) {
            marks.append(passage)
        }
        if document != nil, let extending { marks.append(extending) }
        return marks
    }

    var body: some View {
        GeometryReader { geo in
            let side = geo.size.width >= 800
            let panelWidth = min(450, max(372, geo.size.width * 0.33))
            let reserve = pane != nil && side && !expanded ? panelWidth : 0
            let width = max(1, geo.size.width - reserve)
            let spread = ReaderLayout(width: width, height: geo.size.height, size: font, layout: layout,
                                      pdf: book.isPDF, page: page, count: count)
            ZStack(alignment: .bottomTrailing) {
                VStack(spacing: 0) {
                    header(width: width, spread: spread)
                        .background(ReadingStyle.toolbar)
                    Divider()
                    readingContent(spread, width: width)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .clipped()
                    VStack(spacing: 0) { footer(spread, width: width) }
                        .frame(maxWidth: .infinity)
                        .background(Color(uiColor: ReadingStyle.desk))
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.trailing, reserve)
                .accessibilityHidden(pane != nil && (!side || expanded))
                if pane == nil {
                    notice
                        .padding(.bottom, 58).padding(.horizontal, 8)
                        .frame(maxWidth: .infinity, alignment: .center)
                }
                if let pane {
                    if !side && !expanded {
                        Color.black.opacity(0.15).onTapGesture { requestClose() }
                    }
                    discussion(pane, side: side)
                        .frame(width: side && !expanded ? panelWidth : geo.size.width,
                               height: side || expanded ? geo.size.height :
                                 min(geo.size.height, max(400, geo.size.height * 0.69)))
                        .background(ReadingStyle.surface)
                        .clipShape(RoundedRectangle(cornerRadius: side || expanded ? 0 : 20))
                        .shadow(color: .black.opacity(0.09), radius: 12)
                }
            }
            .sheet(item: $tool) { item in
                NavigationStack {
                    Group {
                        if item == .settings {
                            ReaderSettings(layout: $layout, motion: $motion, size: $font, zoom: $zoom,
                                           pdf: book.isPDF, columns: spread.columns)
                        } else {
                            ReaderIndex(pdf: document, chapters: chapters, leaves: leaves, spread: spread, jump: { index in
                                tool = nil
                                go(index)
                            }, grid: item == .grid)
                        }
                    }
                    .navigationTitle(item == .settings ? item.rawValue : book.title)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { Button("完成") { tool = nil } }
                    .background(ReadingStyle.paper)
                }
                .presentationDetents(item == .settings ? [.medium, .large] : [.large])
            }
        }
        .background(ReadingStyle.paper)
        .tint(ReadingStyle.accent)
        .toolbar(.hidden, for: .navigationBar)
        .task(id: book.id) {
            guard !loaded else { return }
            await openBook()
            await highlights.open(book)
            if document != nil { await restorePDFMarks() }
            if let initialMark, !locate(initialMark) { error = "无法核对当前版本，已保留原摘录。" }
        }
        .onReceive(NotificationCenter.default.publisher(for: ShelfFiles.marksChanged)) { change in
            if change.object as? UUID == book.id { restoreStandaloneMarks() }
        }
        .confirmationDialog("已有讨论的划线", isPresented: Binding(
            get: { legacyHit != nil }, set: { if !$0 { legacyHit = nil } }
        ), titleVisibility: .visible, presenting: legacyHit) { hit in
            Button("继续聊") { continueLegacy(hit) }
            ForEach(highlights.palette.prefix(3)) { ink in
                Button("保留个人划线 · " + ink.name) {
                    UserDefaults.standard.set(ink.id, forKey: HighlightLaunch.colorKey)
                    capture(hit, more: false)
                }
            }
            Button("取消", role: .cancel) {}
        } message: { hit in Text(String(hit.quote.prefix(120))) }
        .sheet(item: $localTools) { mark in
            LocalHighlightTools(store: highlights, item: mark, close: { localTools = nil }, discuss: { value in
                localTools = nil
                let selected = passages(value).map(\.unmarked)
                guard var passage = selected.first else { error = "无法核对原文位置。"; return }
                passage.quote = value.text
                passage.spans = selected.flatMap(\.spans)
                ask(passage)
            })
        }
        .fullScreenCover(isPresented: $localList) {
            LocalHighlightList(store: highlights, select: { item in
                preview = item
            }, close: { localList = false })
            .fullScreenCover(item: $preview) { item in HighlightSourceView(item: item) }
        }
        .onDisappear { ocrTask?.cancel() }
        .readingAlert($error)
    }

    private func header(width: CGFloat, spread: ReaderLayout) -> some View {
        HStack(spacing: 0) {
            Button { dismiss() } label: {
                ReadingStyle.icon("previous-page").frame(width: 44, height: 44).contentShape(Rectangle())
            }.accessibilityLabel(initialMark != nil ? "返回划线" : initialReference == nil ? "返回书架" : "返回讨论")
            Text(book.title).font(ReadingStyle.heading(width > 600 ? 21 : 18, relativeTo: .headline))
                .foregroundStyle(ReadingStyle.ink).lineLimit(1)
                .padding(.leading, width > 600 ? 44 : 2)
                .frame(maxWidth: .infinity, alignment: width > 600 ? .center : .leading)
                .accessibilityAddTraits(.isHeader)
            HStack(spacing: 0) {
                if recognized == nil {
                    Button { tool = .settings } label: {
                        Group {
                            if book.isPDF { ReadingStyle.icon("zoom-in") }
                            else { Text("Aa").font(.system(size: 21, design: .serif)) }
                        }.frame(width: 44, height: 44).contentShape(Rectangle())
                    }.accessibilityLabel(book.isPDF ? "缩放与版式" : "阅读设置")
                        .disabled(extending != nil)
                }
                Menu {
                    Button("本书划线", systemImage: "highlighter") { openHighlights() }
                    if WorkspaceClient.enabled {
                        Button("搜索全部划线", systemImage: "magnifyingglass") { openHighlights("search") }
                        Button("讨论草稿", systemImage: "square.and.pencil") { openHighlights("drafts") }
                        Button("本机划线", systemImage: "iphone") { localList = true }
                    }
                } label: {
                    Image(systemName: "highlighter").frame(width: 44, height: 44).contentShape(Rectangle())
                }.accessibilityLabel("我的划线").disabled(extending != nil)
                Button { openHistory() } label: {
                    ReadingStyle.icon("discussion").frame(width: 44, height: 44).contentShape(Rectangle())
                }.accessibilityLabel(book.isWeb ? "本文讨论" : "本书讨论")
                    .disabled(pane != nil || extending != nil)
                if originalURL != nil || (book.isPDF && recognized == nil) {
                    pageTools(spread)
                }
            }.foregroundStyle(ReadingStyle.ink)
        }.padding(.horizontal, width > 600 ? 18 : 6).padding(.vertical, 3)
    }

    private func pageTools(_ spread: ReaderLayout) -> some View {
        Menu {
            if let originalURL { Link("打开来源网页", destination: originalURL) }
            if book.isPDF {
                if spread.columns == 2 {
                    ForEach(spread.first..<max(spread.first, spread.last + 1), id: \.self) { index in
                        Button("识别第 \(index + 1) 页文字") { Task { await recognize(index) } }
                            .disabled(recognizing || extending != nil)
                    }
                } else {
                    Button("识别本页文字", systemImage: "text.viewfinder") { Task { await recognize(page) } }
                        .disabled(document == nil || recognizing || extending != nil)
                }
            }
        } label: {
            ReadingStyle.icon("more").frame(width: 44, height: 44).contentShape(Rectangle())
        }.accessibilityLabel("阅读工具")
    }

    @ViewBuilder private func readingContent(_ spread: ReaderLayout, width: CGFloat) -> some View {
        let inset: CGFloat = width < 375 ? 5 : width < 640 ? 8 : min(36, width * 0.026)
        if let recognized {
            TextPageView(text: recognized, page: page, kind: .recognized, jump: jump,
                         passages: availableMarks, onOpenMark: openMark) { hit in
                ocrTask?.cancel()
                guard let hit else { return }
                ocrTask = Task {
                    do { try await Task.sleep(for: .milliseconds(420)) } catch { return }
                    if hit.page == page, self.recognized != nil { capture(hit, more: false) }
                }
            }
                .bookPage()
                .padding(inset)
                .background(Color(uiColor: ReadingStyle.desk))
        } else if let document {
            PDFReaderView(document: document, page: spread.first, jump: jump, singlePage: true,
                          paired: spread.columns == 2, zoom: zoom, motion: animation,
                          selectionReset: resetSelection, navigationEnabled: !hasSelection,
                          passages: availableMarks, onOpenMark: openMark,
                          onEdgeTurn: { target in page = target; jump = nil },
                          onSelect: { pdfSelected($0, in: document) }, onPage: go)
                .onChange(of: spread, initial: true) { _, value in
                    pdfColumns = value.columns
                    savePosition(page: page, columns: value.columns)
                }
        } else if articleHTML != nil || !sections.isEmpty {
            PagedArticle(epub: epub, html: articleHTML, sections: sections, fontSize: font,
                         columns: spread.columns, motion: animation, initialOffset: offset,
                         request: request, jump: jump, passages: availableMarks,
                         onLayout: { newLeaves, index, anchor in
                             leaves = newLeaves
                             reportTurn(index, anchor: anchor, columns: spread.columns)
                         },
                         onTurn: { reportTurn($0, anchor: $1, columns: spread.columns) },
                         onSelect: { passage, more in
                             if let passage { capture(passage, more: more) }
                         }, onOpenMark: openMark, onError: { error = $0 })
                .id(book.id)
                .overlay {
                    if leaves.isEmpty, error == nil { ProgressView("正在排版…") }
                }
                .bookPage()
                .padding(.horizontal, inset)
                .padding(.top, min(24, inset))
                .padding(.bottom, 6)
                .background(Color(uiColor: ReadingStyle.desk))
        } else if loaded {
            ContentUnavailableView("无法载入文档", systemImage: "doc")
        } else { ProgressView("正在打开…") }
    }

    @ViewBuilder private func footer(_ spread: ReaderLayout, width: CGFloat) -> some View {
        if recognizing { ProgressView("正在识别…").padding(6) }
        if recognized != nil {
            Button { go(page) } label: {
                Label("返回 PDF 第 \(page + 1) 页", systemImage: "doc.richtext").frame(minHeight: 44)
            }
        }
        if extending != nil && pane == nil {
            HStack {
                Button("取消续选", action: cancelSelection).frame(minHeight: 44)
                Spacer()
                Text("选到下一页的结束处").font(.footnote).foregroundStyle(ReadingStyle.muted)
            }.padding(.horizontal)
        } else if count > 0 && recognized == nil {
            ReaderControls(spread: spread, chapter: width < 640 ? "" :
                            book.isPDF ? "原页" : book.isWeb || epub != nil ? "目录" : "第 \(ReaderPosition.section(for: offset, starts: sectionStarts) + 1) 节",
                           jump: go, contents: { tool = .index }, pages: { tool = .grid })
        } else if recognized == nil { Color.clear.frame(height: 56) }
    }

    @ViewBuilder private var notice: some View {
        if let item = highlights.notice, extending == nil {
            HStack(spacing: 14) {
                Image(systemName: "highlighter").foregroundStyle(ReadingStyle.accent)
                if canExtend {
                    Button("继续到下一页") { extend(item) }
                }
                Button("撤销") {
                    Task {
                        do { try await highlights.remove(item) }
                        catch { self.error = error.localizedDescription }
                    }
                }.accessibilityLabel("撤销刚才的划线")
            }.font(.subheadline).padding(.horizontal, 16).frame(minHeight: 44)
                .background(ReadingStyle.surface, in: Capsule()).shadow(color: .black.opacity(0.1), radius: 6)
        } else if let message = highlights.message {
            Button(message) { Task { await highlights.open(book) } }
                .font(.footnote).padding(.horizontal, 12).frame(minHeight: 44)
                .background(ReadingStyle.surface, in: Capsule())
        } else if let dock, extending == nil, WorkspaceClient.enabled {
            HStack(spacing: 0) {
                Button { openHighlights("resume") } label: {
                    HStack {
                        Text(dock.title).lineLimit(1)
                        Text("· \(dock.count) 段").fixedSize()
                    }.padding(.leading, 16).frame(minHeight: 44)
                }
                Button { self.dock = nil } label: {
                    ReadingStyle.icon("close", size: 14).frame(width: 44, height: 44)
                }.accessibilityLabel("收起草稿标题")
            }.font(.subheadline)
                .background(ReadingStyle.surface, in: Capsule()).shadow(color: .black.opacity(0.1), radius: 6)
        }
    }

    private func openHighlights(_ mode: String = "list", item: ReaderHighlight? = nil) {
        if case .highlights = pane {
            // Preserve the active draft before switching tools on a wide iPad.
            nextHighlights = (mode, item)
            requestClose()
            return
        }
        guard WorkspaceClient.enabled, mode != "list" || highlights.client != nil else { localList = true; return }
        let launch = HighlightLaunch(source: highlights.client?.document ?? "", mode: mode,
                                     marks: item.map { [$0.id] } ?? [], dock: dock)
        expanded = false
        pane = .highlights(launch)
    }

    private func locate(_ item: ReaderHighlight) -> Bool {
        guard item.sourceId == highlights.source else { return false }
        guard let passage = passages(item).first else { return false }
        show(passage)
        return true
    }

    private func capture(_ passage: Passage, more: Bool) {
        do {
            try highlights.add(passage, title: book.title, flow: FlowText(sections: sections), pdf: document)
            if let previous = manualMark, highlights.notice?.id != previous.id {
                Task {
                    do { try await highlights.remove(previous) }
                    catch { self.error = error.localizedDescription }
                }
            }
            manualMark = nil
            jump = nil
            extending = nil
            canExtend = more
            if document != nil { resetSelection += 1 }
        } catch { self.error = error.localizedDescription }
    }

    // Keep one mounted discussion while the available width, keyboard or presentation changes.
    private func discussion(_ current: Pane, side: Bool) -> some View {
        VStack(spacing: 0) {
            HStack {
                panelTitle
                    .font(ReadingStyle.heading(20, relativeTo: .headline))
                    .lineLimit(1).minimumScaleFactor(0.75).accessibilityAddTraits(.isHeader)
                Spacer()
                Button { expanded.toggle() } label: {
                    ReadingStyle.icon(expanded ? "collapse" : "expand", size: 19).frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }.accessibilityLabel(expanded ? "收起讨论" : "展开讨论")
                Button(action: requestClose) {
                    ReadingStyle.icon("close", size: 20).frame(width: 44, height: 44).contentShape(Rectangle())
                }.accessibilityLabel("关闭讨论")
            }
            .padding(.leading, 20).padding(.trailing, 8).padding(.top, side || expanded ? 3 : 12)
            .overlay(alignment: .top) {
                if !side && !expanded { Capsule().fill(ReadingStyle.rule).frame(width: 38, height: 5).padding(.top, 7) }
            }
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 20).onEnded { drag in
                if drag.translation.height < -45 { expanded = true }
                if drag.translation.height > 55 {
                    if expanded { expanded = false }
                    else if !side { requestClose() }
                }
            })
            Divider()
            Group {
                switch current {
                case .highlights(let launch):
                    WorkspaceView(screen: .highlights, launch: launch, onClose: closePane)
                        .id(launch.id)
                        .onAppear {
                            if !side && ["list", "search", "drafts"].contains(launch.mode) { expanded = true }
                        }
                case .question(let passage):
                    QuestionView(book: book, passage: passage, goBack: show)
                case .history:
                    HistoryView(book: book, goBack: show, didRemove: clearRemovedSelection)
                case .sharedHistory(let client):
                    SharedHistoryView(client: client, book: book, local: localHistory, goBack: show, didRemove: clearRemovedSelection,
                                      onLoad: { rows in
                        let flow = FlowText(sections: sections)
                        sharedMarks = Dictionary(uniqueKeysWithValues: rows.compactMap { row in
                            row.anchor.locate(flow: flow, pdf: document).map { (row.id, $0) }
                        })
                    }, open: { id in
                        pane = .sharedChat(client, id, id.flatMap { sharedMarks[$0] })
                    })
                case .sharedChat(let client, let id, let passage):
                    SharedDiscussionView(client: client, highlights: highlights, initialID: id, passage: passage, goBack: show,
                                         makeAnchor: {
                        try SharedDiscussion.selection(passage, flow: FlowText(sections: sections), pdf: document)
                    }, created: { session in
                        if let passage { sharedMarks[session] = passage }
                    })
                case .discussion(let item):
                    if let passage = item.passage, !item.isDeleted {
                        QuestionView(book: book, passage: passage, prior: item, goBack: show)
                    } else {
                        HistoryView(book: book, goBack: show, didRemove: clearRemovedSelection)
                    }
                }
            }.frame(maxWidth: expanded ? 790 : .infinity)
        }.frame(maxWidth: .infinity)
    }

    @ViewBuilder private var panelTitle: some View {
        if case .highlights(let launch) = pane {
            Text(launch.mode == "drafts" ? "讨论草稿" : launch.mode == "discuss" ? "讨论" : "我的划线")
        } else if case .sharedHistory = pane {
            Menu {
                Picker("讨论记录", selection: $localHistory) {
                    Text("共用讨论").tag(false)
                    Text("本机记录").tag(true)
                }
            } label: {
                HStack(spacing: 6) {
                    Text(localHistory ? "本机记录" : "共用讨论")
                    Image(systemName: "chevron.down").font(.caption)
                }.frame(minHeight: 44).contentShape(Rectangle())
            }.accessibilityHint("切换讨论记录")
        } else if case .history = pane {
            Text(book.isWeb ? "本文讨论" : "本书讨论")
        } else if case .sharedChat = pane {
            Text("阅读伙伴")
        } else {
            Text("选段讨论")
        }
    }

    private func openHistory() {
        localHistory = false
        do {
            if let client = try SharedDiscussion.connected(to: book) { pane = .sharedHistory(client) }
            else { pane = .history }
        } catch {
            sharedMarks.removeAll()
            pane = .history
            self.error = error.localizedDescription
        }
    }
    private func requestClose() {
        if case .highlights(let launch) = pane, let flush = launch.dismissal.request { flush() }
        else { closePane() }
    }
    private func closePane() {
        if case .highlights(let launch) = pane {
            dock = launch.dismissal.dock
            Task { await highlights.open(book) }
        }
        pane = nil
        expanded = false
        if let (mode, item) = nextHighlights {
            nextHighlights = nil
            openHighlights(mode, item: item)
        }
    }

    private func restoreStandaloneMarks() {
        guard epub != nil else { return }
        do {
            let flow = FlowText(sections: sections)
            var marks = [String: Passage]()
            for mark in try ShelfFiles.marks(book.id) {
                guard UUID(uuidString: mark.session) != nil, let start = mark.anchor.start,
                      let text = mark.anchor.text, text.utf16.count <= 4000 else { continue }
                marks[mark.session] = flow.selection(start: start, quote: text, before: nil, after: nil)
            }
            standaloneMarks = marks
        } catch { self.error = error.localizedDescription }
    }

    private func openMark(_ hit: Passage) {
        guard extending == nil else { return }
        if let id = hit.highlightID, let item = highlights.items.first(where: { $0.id == id }) {
            if highlights.isShared(item) { openHighlights("tools", item: item) }
            else { localTools = item }
            return
        }
        guard pane == nil else { return }
        legacyHit = hit
    }

    private func continueLegacy(_ hit: Passage) {
        let item = discussions.first(where: { $0.passage == hit })
        let saved = item.flatMap { try? JSONDecoder().decode(SavedTurn.self, from: $0.passageData) }
        let session = sharedMarks.first { $0.value == hit }?.key
            ?? standaloneMarks.first { $0.value == hit }?.key
            ?? (saved?.received == true ? saved?.session : nil)
        do {
            if let client = try SharedDiscussion.connected(to: book) {
                pane = .sharedChat(client, session, hit)
            } else if let item { pane = .discussion(item) }
            else if session != nil { pane = .question(hit) }
            else { return }
        } catch { self.error = error.localizedDescription; return }
        jump = SourceJump(passage: hit)
        if book.isPDF { page = hit.page }
    }

    private func ask(_ passage: Passage) {
        do {
            if let client = try SharedDiscussion.connected(to: book) { pane = .sharedChat(client, nil, passage) }
            else { pane = .question(passage) }
        } catch { self.error = error.localizedDescription; return }
        extending = nil
        canExtend = false
        request = FlowRequest(action: .cancel)
        resetSelection += 1
        if book.isPDF { page = passage.page }
        jump = SourceJump(passage: passage)
    }

    private func cancelSelection() {
        if let extending, book.isPDF { page = extending.page }
        manualMark = nil
        extending = nil
        jump = nil
        canExtend = false
        request = FlowRequest(action: .cancel)
        resetSelection += 1
    }

    private func extend(_ mark: ReaderHighlight) {
        let parts = passages(mark)
        guard var passage = parts.first?.unmarked, canExtend else { return }
        passage.quote = mark.text
        passage.spans = parts.flatMap(\.spans)
        manualMark = mark
        extending = passage
        canExtend = false
        if book.isPDF {
            page = (passage.spans.last?.page ?? passage.page) + 1
            resetSelection += 1
            jump = nil
        } else { request = FlowRequest(action: .extend(passage)) }
    }

    private func pdfSelected(_ value: Passage?, in document: PDFDocument) {
        guard var value else { return }
        if let extending {
            guard let joined = ReaderLayout.joinPDF(extending, value, document: document) else { return }
            value = joined
        }
        capture(value, more: ReaderLayout.pdfTail(value, document: document))
    }

    @MainActor private func openBook() async {
        defer { loaded = true }
        do {
            let id = book.id
            if book.isWeb {
                let title = book.title
                let presentation = try await Task.detached {
                    let article = try ArticleSnapshot.read(id)
                    let metadata = try ArticleSnapshot.metadata(id)
                    return (article.document(title: title, meta: metadata), metadata.sourceURL)
                }.value
                offset = ReaderPosition.restore(id, section: 0, sections: [])
                articleHTML = presentation.0
                originalURL = presentation.1
            } else if book.isPDF {
                guard let pdf = PDFDocument(url: Documents.original(id, pdf: true)), pdf.pageCount > 0,
                      !pdf.isLocked else { throw ReadingError.message("无法读取书架中的 PDF。") }
                page = min(pdf.pageCount - 1, max(0, Int(book.page)))
                document = pdf
            } else {
                let isEpub = book.isEpub
                let (pages, snapshot) = try await Task.detached { () throws -> ([String], EpubSnapshot?) in
                    if isEpub {
                        let snapshot = try EpubSnapshot.read(id)
                        return (Documents.sections(snapshot.text), snapshot)
                    }
                    let text = try String(contentsOf: Documents.directory(id).appending(path: "reader.txt"),
                                          encoding: .utf8)
                    return (Documents.sections(text), nil)
                }.value
                epub = snapshot
                chapters = snapshot?.chapters ?? []
                guard !pages.isEmpty else { throw ReadingError.message("文档没有正文。") }
                var start = 0
                sectionStarts = pages.map { section in
                    defer { start += section.utf16.count }
                    return start
                }
                offset = ReaderPosition.restore(id, section: Int(book.page), sections: pages)
                sections = pages
                restoreStandaloneMarks()
            }
            if let ref = initialReference {
                if let target = ShelfFiles.locate(ref, local: id, pdf: book.isPDF) { show(target) }
                else if let n = ref.page, n > 0 { go(n - 1) }
            }
        } catch { self.error = error.localizedDescription }
    }

    private func reportTurn(_ index: Int, anchor: Int, columns: Int) {
        guard leaves.indices.contains(index) else { return }
        request = nil
        page = index
        guard extending == nil else { return }
        offset = max(0, anchor)
        savePosition(page: index, columns: columns)
    }

    private func savePosition(page index: Int, columns: Int) {
        guard initialReference == nil, initialMark == nil, !book.isDeleted, count > 0, extending == nil else { return }
        let defaults = UserDefaults.standard
        let end = min(count, index / columns * columns + columns)
        let progress = Int((Double(end) * 100 / Double(count)).rounded())
        defaults.set(progress, forKey: "reader.progress." + book.id.uuidString)
        let sourcePage: Int
        if book.isPDF { sourcePage = index }
        else {
            defaults.set(offset, forKey: ReaderPosition.key(book.id))
            sourcePage = ReaderPosition.section(for: offset, starts: sectionStarts)
        }
        guard Int(book.page) != sourcePage else { return }
        book.page = Int64(sourcePage)
        do { try db.save() } catch { self.error = error.localizedDescription }
    }

    private func go(_ index: Int) {
        guard index >= 0, index < count, extending == nil else { return }
        jump = nil
        canExtend = false
        if book.isPDF {
            resetSelection += 1
            recognized = nil
            page = index
            savePosition(page: index, columns: pdfColumns)
        } else { request = FlowRequest(action: .page(index)) }
    }

    @MainActor private func recognize(_ index: Int) async {
        let id = book.id, current = page
        recognizing = true
        defer { recognizing = false }
        do {
            let text = try await Task.detached { try Documents.recognizePage(id: id, index: index) }.value
            if page == current {
                go(index)
                recognized = text
            }
        } catch { self.error = error.localizedDescription }
    }

    private func clearRemovedSelection(_ passage: Passage?) {
        if case .discussion = pane { closePane() }
        guard let passage else { return }
        if jump?.passage == passage { jump = nil }
    }

    private func show(_ passage: Passage) {
        closePane()
        if book.isPDF {
            guard passage.page >= 0, passage.page < count else { error = "无法找到对应的原页。"; return }
            go(passage.page)
        }
        if passage.kind == .recognized {
            do {
                recognized = try String(contentsOf: Documents.directory(book.id)
                    .appending(path: "ocr-\(passage.page).txt"), encoding: .utf8)
            } catch { self.error = error.localizedDescription; return }
        } else { recognized = nil }
        jump = SourceJump(passage: passage)
    }

    @MainActor private func restorePDFMarks() async {
        let url = Documents.original(book.id, pdf: true)
        // Fill in geometry once for pre-update selections. Keep the saved turn and its citations intact.
        for item in Array(discussions) {
            if Task.isCancelled { return }
            guard var passage = item.passage, passage.kind == .pdf, passage.regions?.isEmpty != false,
                  passage.spans.contains(where: { $0.range.length > 0 }) else { continue }
            let saved = item.passageData
            let anchor = passage
            let regions = await Task.detached(priority: .utility) {
                guard let pdf = PDFDocument(url: url) else { return [Passage.Region]() }
                return (try? ScannedMarks.recover(anchor, in: pdf)) ?? []
            }.value
            guard !Task.isCancelled, !regions.isEmpty, !item.isDeleted, item.managedObjectContext != nil, item.passageData == saved else { continue }
            passage.regions = regions
            do {
                if var turn = try? JSONDecoder().decode(SavedTurn.self, from: saved) {
                    turn.passage = passage
                    item.passageData = try JSONEncoder().encode(turn)
                } else { item.passageData = try JSONEncoder().encode(passage) }
                try db.save()
            } catch { self.error = error.localizedDescription; return }
        }
    }
}

struct HighlightSourceView: View {
    let item: ReaderHighlight
    @Environment(\.dismiss) private var dismiss
    @FetchRequest(sortDescriptors: []) private var books: FetchedResults<Book>

    var body: some View {
        let book = books.first { !$0.isDeleted && ShelfFiles.cachedID($0.id) == item.sourceId }
        if let book {
            ReaderView(book: book, initialMark: item)
        } else {
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        Text(item.title).font(ReadingStyle.heading(26))
                        Text("本机没有这本书，重新加入相同版本后可定位原文。")
                            .font(.footnote).foregroundStyle(ReadingStyle.muted)
                        Text(item.text).font(ReadingStyle.prose())
                        if let thought = item.thought { Text(thought) }
                    }.padding(20)
                }.background(ReadingStyle.paper)
                .toolbar { Button("返回") { dismiss() } }
            }
        }
    }
}
