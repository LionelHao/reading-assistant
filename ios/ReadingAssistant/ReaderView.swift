import SwiftUI
import PDFKit
import CoreData

struct ReaderView: View {
    @ObservedObject var book: Book
    var initialReference: CloudReference? = nil
    @FetchRequest private var discussions: FetchedResults<Discussion>

    init(book: Book, initialReference: CloudReference? = nil) {
        self.book = book
        self.initialReference = initialReference
        _discussions = FetchRequest(sortDescriptors: [SortDescriptor(\Discussion.created, order: .reverse)],
                                    predicate: NSPredicate(format: "bookID == %@", book.id as NSUUID))
    }

    @Environment(\.managedObjectContext) private var db
    @State private var articleHTML: String?
    @State private var originalURL: URL?
    @State private var pages: [String] = []
    @State private var referencePage: Int?
    @State private var document: PDFDocument?
    @State private var selected: Passage?
    @State private var jump: SourceJump?
    @State private var recognized: String?
    @State private var recognizing = false
    @State private var pane: Pane?
    @State private var error: String?

    enum Pane: Identifiable {
        case question(Passage), history, discussion(Discussion)
        var id: Int { switch self { case .question: return 0; case .history: return 1; case .discussion: return 2 } }
    }

    private var page: Int {
        if let initial = initialReference?.page { return referencePage ?? max(0, initial - 1) }
        return Int(book.page)
    }
    private var count: Int { document?.pageCount ?? pages.count }

    var body: some View {
        let passages = discussions.compactMap(\.passage)
        VStack(spacing: 0) {
            if let articleHTML {
                ArticleReader(html:articleHTML,jump:jump, passages: passages,onSelect:{ selected = $0 },
                              onMissingQuote:{ error = "已打开文章，未能唯一定位这段引用。" })
            } else if let recognized {
                TextPageView(text: recognized, page: page, kind: .recognized, jump: jump, passages: passages) { selected = $0 }
            } else if let document {
                PDFReaderView(document: document, page: page, jump: jump, singlePage: initialReference != nil, passages: passages,
                              onOpenMark: { passage in
                                  if let record = discussions.first(where: { $0.passage == passage }) { pane = .discussion(record) }
                              },
                              onSelect: { selected = $0 }, onPage: turn)
            } else if pages.indices.contains(page) {
                TextPageView(text: pages[page], page: page, kind: .text, jump: jump, passages: passages) { selected = $0 }
            } else { Spacer(); Text(error == nil ? "正在打开…" : "无法载入文档"); Spacer() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ReadingStyle.paper)
        .navigationTitle(book.title).navigationBarTitleDisplayMode(.inline)
        .toolbar(.visible, for: .navigationBar)
        .toolbarBackground(ReadingStyle.paper, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button(book.isWeb ? "本文讨论" : "本书讨论", systemImage: "text.bubble") { pane = .history }
                    if let originalURL { Link("打开来源网页",destination:originalURL) }
                    if book.isPDF {
                        if recognized != nil {
                            Button("查看 PDF 原页", systemImage: "doc.richtext") {
                                recognized = nil; selected = nil; jump = nil
                            }
                        } else {
                            Button("识别本页文字", systemImage: "text.viewfinder") { Task { await recognize() } }
                                .disabled(document == nil || recognizing)
                        }
                    }
                } label: { Image(systemName: "ellipsis") }
                .accessibilityLabel("阅读工具")
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 8) {
                if recognizing { ProgressView("正在识别本页…") }
                if recognized != nil {
                    Button("返回 PDF 原页", systemImage: "doc.richtext") {
                        recognized = nil; selected = nil; jump = nil
                    }
                }
                if count > 0 {
                    ProgressView(value: Double(page + 1), total: Double(count))
                        .tint(ReadingStyle.accent).accessibilityLabel("阅读进度")
                }
                ViewThatFits(in: .horizontal) {
                    HStack { if !book.isWeb { pagination }; Spacer(minLength: 12); askButton }
                    VStack { if !book.isWeb { pagination }; askButton }
                }
            }.padding(.horizontal, 18).padding(.vertical, 8).background(ReadingStyle.paper)
        }
        .task {
            await openBook()
            if document != nil { await restorePDFMarks() }
        }
        .sheet(item: $pane) { pane in
            switch pane {
            case .question(let passage): QuestionView(book: book, passage: passage, goBack: show)
            case .history: HistoryView(book: book, goBack: show, didRemove: clearRemovedSelection)
            case .discussion(let record): HistoryView(book: book, discussion: record, goBack: show, didRemove: clearRemovedSelection)
            }
        }
        .readingAlert($error)
    }

    private var pagination: some View {
        HStack(spacing: 0) {
            Button { turn(page - 1) } label: {
                Image(systemName: "chevron.left").frame(width: 44, height: 44)
            }.disabled(page == 0).accessibilityLabel(book.isPDF ? "上一页" : "上一节")
            Text(count == 0 ? "…" : "\(page + 1) / \(count)")
                .font(.subheadline.monospacedDigit()).foregroundStyle(ReadingStyle.ink)
            Button { turn(page + 1) } label: {
                Image(systemName: "chevron.right").frame(width: 44, height: 44)
            }.disabled(page + 1 >= count).accessibilityLabel(book.isPDF ? "下一页" : "下一节")
        }.fixedSize(horizontal: true, vertical: false)
    }

    private var askButton: some View {
        Button { if let selected { pane = .question(selected) } } label: {
            Label("选段提问", systemImage: "text.bubble")
        }.buttonStyle(ReadingAction()).disabled(selected == nil)
            .accessibilityHint("先长按正文选择文字")
    }

    @MainActor private func openBook() async {
        do {
            let id = book.id
            if book.isWeb {
                let title = book.title
                let presentation = try await Task.detached {
                    let article = try ArticleSnapshot.read(id)
                    let metadata = try ArticleSnapshot.metadata(id)
                    return (article.document(title:title,meta:metadata),metadata.sourceURL)
                }.value
                articleHTML = presentation.0
                originalURL = presentation.1
            } else if book.isPDF {
                guard let pdf = PDFDocument(url: Documents.original(id, pdf: true)), pdf.pageCount > 0
                else { throw ReadingError.message("无法读取书架中的 PDF。") }
                document = pdf
            } else {
                pages = try await Task.detached {
                    let text = try String(contentsOf: Documents.directory(id).appending(path: "reader.txt"),
                                          encoding: .utf8)
                    return Documents.sections(text)
                }.value
            }
            if page >= count || page < 0 { turn(0) }
            if let ref = initialReference {
                if let target = ShelfFiles.locate(ref, local: id, pdf: book.isPDF) { show(target) }
                else if let n = ref.page, n > 0 { turn(n - 1) }
            }
        } catch { self.error = error.localizedDescription }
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

    private func turn(_ index: Int) {
        guard index >= 0, index < count, index != page else { return }
        selected = nil
        recognized = nil
        jump = nil
        if initialReference?.page != nil { referencePage = index; return }
        book.page = Int64(index)
        do { try db.save() } catch { self.error = error.localizedDescription }
    }

    @MainActor private func recognize() async {
        let index = page
        let id = book.id
        recognizing = true
        defer { recognizing = false }
        do {
            let text = try await Task.detached { try Documents.recognizePage(id: id, index: index) }.value
            if page == index { recognized = text; selected = nil }
        } catch { self.error = error.localizedDescription }
    }

    private func clearRemovedSelection(_ passage: Passage?) {
        guard let passage else { return }
        if jump?.passage == passage { jump = nil }
        if selected == passage { selected = nil }
    }

    private func show(_ passage: Passage) {
        pane = nil
        turn(passage.page)
        if passage.kind == .recognized {
            do {
                recognized = try String(contentsOf: Documents.directory(book.id)
                    .appending(path: "ocr-\(page).txt"), encoding: .utf8)
            } catch { self.error = error.localizedDescription; return }
        } else { recognized = nil }
        selected = passage.spans.contains(where: { $0.range.length > 0 }) ? passage : nil
        jump = SourceJump(passage: passage)
    }
}
