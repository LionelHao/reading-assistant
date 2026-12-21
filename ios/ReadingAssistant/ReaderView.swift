import SwiftUI
import PDFKit
import CoreData

struct ReaderView: View {
    @ObservedObject var book: Book
    let initialReference: CloudReference?
    @FetchRequest private var discussions: FetchedResults<Discussion>

    init(book: Book, initialReference: CloudReference? = nil) {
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
    @State private var articleHTML: String?
    @State private var originalURL: URL?
    @State private var sections: [String] = []
    @State private var sectionStarts: [Int] = []
    @State private var leaves: [FlowLeaf] = []
    @State private var request: FlowRequest?
    @State private var page = 0
    @State private var offset = 0
    @State private var document: PDFDocument?
    @State private var selected: Passage?
    @State private var canExtend = false
    @State private var extending: Passage?
    @State private var resetSelection = 0
    @State private var jump: SourceJump?
    @State private var recognized: String?
    @State private var recognizing = false
    @State private var tool: Tool?
    @State private var pane: Pane?
    @State private var sharedMarks: [String: Passage] = [:]
    @State private var expanded = false
    @State private var error: String?
    @State private var loaded = false

    enum Pane {
        case question(Passage), history, discussion(Discussion)
        case sharedHistory(SharedDiscussion)
        case sharedChat(SharedDiscussion, String?, Passage?)
    }
    enum Tool: String, Identifiable {
        case settings = "阅读设置", index = "目录", grid = "多页浏览"
        var id: String { rawValue }
    }

    private var count: Int { document?.pageCount ?? leaves.count }
    private var animation: String { reduced ? "none" : motion }
    private var hasSelection: Bool { selected != nil || extending != nil }
    private var availableMarks: [Passage] {
        var marks = discussions.compactMap(\.passage)
        marks.append(contentsOf: sharedMarks.values)
        if document != nil, let extending { marks.append(selected ?? extending) }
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
                    Divider()
                    readingContent(spread)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .clipped()
                    Divider()
                    footer(spread, width: width)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.trailing, reserve)
                .accessibilityHidden(pane != nil && (!side || expanded))
                if let pane {
                    if !side && !expanded {
                        Color.black.opacity(0.15).onTapGesture { closePane() }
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
                            ScrollView {
                                ReaderSettings(layout: $layout, motion: $motion, size: $font, zoom: $zoom,
                                               pdf: book.isPDF, columns: spread.columns)
                            }
                        } else {
                            ReaderIndex(pdf: document, leaves: leaves, spread: spread, jump: { index in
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
            if document != nil { await restorePDFMarks() }
        }
        .readingAlert($error)
    }

    private func header(width: CGFloat, spread: ReaderLayout) -> some View {
        HStack(spacing: 0) {
            Button { dismiss() } label: {
                HStack(spacing: 2) {
                    ReadingStyle.icon("previous-page")
                    if width > 600 && initialReference == nil { Text("书架") }
                }.frame(minWidth: 44, minHeight: 44)
            }.accessibilityLabel(initialReference == nil ? "返回书架" : "返回讨论")
            Text(book.title).font(ReadingStyle.heading(width > 600 ? 21 : 18))
                .foregroundStyle(ReadingStyle.ink).lineLimit(1)
                .padding(.leading, width > 600 ? 66 : 2)
                .frame(maxWidth: .infinity, alignment: width > 600 ? .center : .leading)
            HStack(spacing: 0) {
                Button { tool = .settings } label: {
                    Group {
                        if book.isPDF { ReadingStyle.icon("zoom-in") }
                        else { Text("Aa").font(.system(size: 21, design: .serif)) }
                    }.frame(width: 44, height: 44)
                }.accessibilityLabel(book.isPDF ? "缩放与版式" : "阅读设置")
                    .disabled(recognized != nil || extending != nil)
                Button { openHistory() } label: {
                    ReadingStyle.icon("discussion").frame(width: 44, height: 44)
                }.accessibilityLabel("本书讨论").disabled(pane != nil || extending != nil)
                Menu {
                    Button("多页浏览", systemImage: "square.grid.3x3") { tool = .grid }
                        .disabled(count == 0 || extending != nil)
                    Button("本书讨论", systemImage: "text.bubble", action: openHistory)
                        .disabled(pane != nil || extending != nil)
                    if let originalURL { Link("打开来源网页", destination: originalURL) }
                    if book.isPDF {
                        if recognized != nil {
                            Button("返回 PDF 原页", systemImage: "doc.richtext") { go(page) }
                        } else if spread.columns == 2 {
                            ForEach(spread.first..<max(spread.first, spread.last + 1), id: \.self) { index in
                                Button("识别第 \(index + 1) 页文字") { Task { await recognize(index) } }
                                    .disabled(recognizing || extending != nil)
                            }
                        } else {
                            Button("识别本页文字", systemImage: "text.viewfinder") { Task { await recognize(page) } }
                                .disabled(document == nil || recognizing || extending != nil)
                        }
                    }
                } label: { ReadingStyle.icon("more").frame(width: 44, height: 44) }
                .accessibilityLabel("阅读工具")
            }.foregroundStyle(ReadingStyle.ink)
        }.padding(.horizontal, width > 600 ? 18 : 6).padding(.vertical, 3)
    }

    @ViewBuilder private func readingContent(_ spread: ReaderLayout) -> some View {
        if let recognized {
            TextPageView(text: recognized, page: page, kind: .recognized, jump: jump,
                         passages: availableMarks) { selected = $0 }
        } else if let document {
            PDFReaderView(document: document, page: spread.first, jump: jump, singlePage: true,
                          paired: spread.columns == 2, zoom: zoom, motion: animation,
                          selectionReset: resetSelection, navigationEnabled: !hasSelection,
                          passages: availableMarks, onOpenMark: openMark,
                          onSelect: { pdfSelected($0, in: document) }, onPage: go)
                .onChange(of: spread, initial: true) { _, value in
                    pdfColumns = value.columns
                    savePosition(page: page, columns: value.columns)
                }
        } else if articleHTML != nil || !sections.isEmpty {
            PagedArticle(html: articleHTML, sections: sections, fontSize: font,
                         columns: spread.columns, motion: animation, initialOffset: offset,
                         request: request, jump: jump, passages: availableMarks,
                         onLayout: { newLeaves, index, anchor in
                             leaves = newLeaves
                             reportTurn(index, anchor: anchor, columns: spread.columns)
                         },
                         onTurn: { reportTurn($0, anchor: $1, columns: spread.columns) },
                         onSelect: { passage, more in
                             selected = passage
                             canExtend = more
                         }, onOpenMark: openMark, onError: { error = $0 })
                .id(book.id)
                .overlay {
                    if leaves.isEmpty, error == nil { ProgressView("正在排版…") }
                }
                .background(ReadingStyle.surface)
                .padding(spread.columns == 2 ? 12 : 0)
                .background(ReadingStyle.rail)
        } else if loaded {
            ContentUnavailableView("无法载入文档", systemImage: "doc")
        } else { ProgressView("正在打开…") }
    }

    @ViewBuilder private func footer(_ spread: ReaderLayout, width: CGFloat) -> some View {
        if recognizing { ProgressView("正在识别…").padding(6) }
        if recognized != nil {
            Button("返回 PDF 第 \(page + 1) 页", systemImage: "doc.richtext") { go(page) }
                .frame(minHeight: 40)
        }
        if hasSelection && pane == nil {
            HStack(spacing: 10) {
                Button("取消") { cancelSelection() }.frame(minWidth: 46, minHeight: 44)
                Spacer(minLength: 0)
                if extending != nil {
                    if selected == nil {
                        Text("选到下一页的结束处").font(.footnote).foregroundStyle(ReadingStyle.muted)
                    } else { Text("已选 2 页").font(.footnote) }
                } else if canExtend {
                    Button("继续到下一页", action: extend).frame(minHeight: 44)
                }
                Button {
                    if let passage = selected { ask(passage) }
                } label: {
                    if extending != nil { Text("完成") }
                    else { Text("选段提问") }
                }.buttonStyle(ReadingAction()).disabled(selected == nil)
            }
            .font(.subheadline).padding(.horizontal, 14).padding(.vertical, 6)
        } else if count > 0 && recognized == nil {
            ReaderControls(spread: spread, chapter: width < 640 ? "" :
                            book.isPDF ? "原页" : book.isWeb ? "目录" : "第 \(ReaderPosition.section(for: offset, starts: sectionStarts) + 1) 节",
                           jump: go, contents: { tool = .index }, pages: { tool = .grid })
        } else if recognized == nil { Color.clear.frame(height: 56) }
    }

    // Keep one mounted discussion while the available width, keyboard or presentation changes.
    private func discussion(_ current: Pane, side: Bool) -> some View {
        VStack(spacing: 0) {
            HStack {
                Text(panelTitle).font(ReadingStyle.heading(20))
                Spacer()
                Button { expanded.toggle() } label: {
                    ReadingStyle.icon(expanded ? "collapse" : "expand", size: 19).frame(width: 44, height: 44)
                }.accessibilityLabel(expanded ? "收起讨论" : "展开讨论")
                Button(action: closePane) {
                    ReadingStyle.icon("close", size: 20).frame(width: 44, height: 44)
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
                    else if !side { closePane() }
                }
            })
            Divider()
            Group {
                switch current {
                case .question(let passage):
                    QuestionView(book: book, passage: passage, goBack: show)
                case .history:
                    HistoryView(book: book, goBack: show, didRemove: clearRemovedSelection)
                case .sharedHistory(let client):
                    SharedHistoryView(client: client, book: book, goBack: show, didRemove: clearRemovedSelection,
                                      onLoad: { rows in
                        let flow = FlowText(sections: sections)
                        sharedMarks = Dictionary(uniqueKeysWithValues: rows.compactMap { row in
                            row.anchor.locate(flow: flow, pdf: document).map { (row.id, $0) }
                        })
                    }, open: { id in
                        pane = .sharedChat(client, id, id.flatMap { sharedMarks[$0] })
                    })
                case .sharedChat(let client, let id, let passage):
                    SharedDiscussionView(client: client, initialID: id, passage: passage, goBack: show,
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

    private var panelTitle: String {
        if case .history = pane { return book.isWeb ? "本文讨论" : "本书讨论" }
        if case .sharedHistory = pane { return book.isWeb ? "本文讨论" : "本书讨论" }
        if case .sharedChat = pane { return "阅读伙伴" }
        return "选段讨论"
    }
    private func openHistory() {
        do {
            if let client = try SharedDiscussion.connected(to: book) { pane = .sharedHistory(client) }
            else { pane = .history }
        } catch {
            sharedMarks.removeAll()
            pane = .history
            self.error = error.localizedDescription
        }
    }
    private func closePane() {
        pane = nil
        expanded = false
    }

    private func openMark(_ hit: Passage) {
        guard pane == nil, extending == nil else { return }
        let item = discussions.first(where: { $0.passage == hit })
        let saved = item.flatMap { try? JSONDecoder().decode(SavedTurn.self, from: $0.passageData) }
        let session = sharedMarks.first { $0.value == hit }?.key ?? (saved?.received == true ? saved?.session : nil)
        do {
            if let client = try SharedDiscussion.connected(to: book) {
                pane = .sharedChat(client, session, hit)
            } else if let item { pane = .discussion(item) }
            else { return }
        } catch { self.error = error.localizedDescription; return }
        selected = nil
        jump = SourceJump(passage: hit)
        if book.isPDF { page = hit.page }
    }

    private func ask(_ passage: Passage) {
        do {
            if let client = try SharedDiscussion.connected(to: book) { pane = .sharedChat(client, nil, passage) }
            else { pane = .question(passage) }
        } catch { self.error = error.localizedDescription; return }
        selected = nil
        extending = nil
        canExtend = false
        request = FlowRequest(action: .cancel)
        resetSelection += 1
        if book.isPDF { page = passage.page }
        jump = SourceJump(passage: passage)
    }

    private func cancelSelection() {
        if let extending, book.isPDF { page = extending.page }
        extending = nil
        selected = nil
        jump = nil
        canExtend = false
        request = FlowRequest(action: .cancel)
        resetSelection += 1
    }

    private func extend() {
        guard let passage = selected, canExtend else { return }
        extending = passage
        selected = nil
        canExtend = false
        if book.isPDF {
            page = passage.page + 1
            resetSelection += 1
            jump = nil
        } else { request = FlowRequest(action: .extend) }
    }

    private func pdfSelected(_ value: Passage?, in document: PDFDocument) {
        guard pane == nil else { return }
        if let extending {
            selected = value.flatMap { ReaderLayout.joinPDF(extending, $0, document: document) }
        } else {
            selected = value
            canExtend = value.map { ReaderLayout.pdfTail($0, document: document) } ?? false
        }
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
                let pages = try await Task.detached {
                    let text = try String(contentsOf: Documents.directory(id).appending(path: "reader.txt"),
                                          encoding: .utf8)
                    return Documents.sections(text)
                }.value
                guard !pages.isEmpty else { throw ReadingError.message("文档没有正文。") }
                var start = 0
                sectionStarts = pages.map { section in
                    defer { start += section.utf16.count }
                    return start
                }
                offset = ReaderPosition.restore(id, section: Int(book.page), sections: pages)
                sections = pages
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
        guard initialReference == nil, !book.isDeleted, count > 0, extending == nil else { return }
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
        selected = nil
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
        if selected == passage { selected = nil }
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
        selected = nil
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
