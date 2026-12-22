#!/bin/sh
# Exercise the shared native implementations on an Apple silicon Mac.
set -eu
cd "$(dirname "$0")/.."
build_dir=$(mktemp -d -t reading-ios-check)
trap 'rm -rf "$build_dir"' EXIT
typecheck_probe() {
    # Keep the reader's views and extensions. Only the probe owns @main in
    # this compilation. The production file and Xcode target are unchanged.
    probe_sdk=$(xcrun --sdk iphoneos --show-sdk-path)
    sed '/^@main$/d' ReadingAssistant/ReadingAssistantApp.swift > "$build_dir/ReadingAssistantApp.swift"
    set -- Tests/SyntheticModel.swift Tests/RAGDeviceProbe.swift "$build_dir/ReadingAssistantApp.swift"
    for source in ReadingAssistant/*.swift; do
        if [ "$source" != ReadingAssistant/ReadingAssistantApp.swift ]; then
            set -- "$@" "$source"
        fi
    done
    xcrun swiftc -typecheck -target arm64-apple-ios17.0 -sdk "$probe_sdk" "$@"
    echo "PASS standalone RAG probe typecheck (arm64 iphoneos)"
}
case "${1:-}" in
    --probe-typecheck) typecheck_probe; exit 0 ;;
    --shelf-roundtrip) typecheck_probe ;;
esac
test "$(plutil -extract UIUserInterfaceStyle raw ReadingAssistant/Info.plist)" = Light
echo "PASS fixed light application appearance"
node ../scripts/build-mobile.mjs "$build_dir"
cp -R ReadingAssistant/BookPaper "$build_dir/"
cp ../prompts/manifest.json "$build_dir/"
cp -R ../prompts/portable "$build_dir/"
sdk=$(xcrun --sdk macosx --show-sdk-path)
frameworks="$sdk/System/iOSSupport/System/Library/Frameworks"
compile() {
    xcrun swiftc -target arm64-apple-ios17.0-macabi -sdk "$sdk" \
        -Fsystem "$frameworks" -L "$sdk/System/iOSSupport/usr/lib" \
        -L "$sdk/System/iOSSupport/usr/lib/swift" "$@"
}
compile ReadingAssistant/*.swift -o "$build_dir/ReadingAssistant"
compile -D READER_CHECKS ReadingAssistant/WorkspaceClient.swift ReadingAssistant/WorkspaceView.swift ReadingAssistant/PersonalRAGSettings.swift \
    ReadingAssistant/SharedDiscussion.swift ReadingAssistant/SharedDiscussionQuality.swift Tests/SharedDiscussionChecks.swift \
    ReadingAssistant/ReplyMarkdown.swift Tests/ReplyMarkdownChecks.swift \
    ReadingAssistant/ReaderHighlights.swift ReadingAssistant/ReaderLayout.swift ReadingAssistant/PagedArticle.swift ReadingAssistant/ShelfDesign.swift \
    ReadingAssistant/Document.swift ReadingAssistant/ArticleReader.swift ReadingAssistant/ModelClient.swift ReadingAssistant/PromptCatalog.swift \
    ReadingAssistant/ScannedMarks.swift ReadingAssistant/SelectionViews.swift ReadingAssistant/ReadingStyle.swift ReadingAssistant/CloudPilot.swift ReadingAssistant/CloudShelf.swift ReadingAssistant/OfflineRAG.swift \
    ReadingAssistant/PersonalRAG.swift ReadingAssistant/MobileRetrieval.swift ReadingAssistant/KnowledgeSearch.swift Tests/ReaderChecks.swift Tests/UniversalReaderChecks.swift Tests/ShelfChecks.swift \
    Tests/SyntheticModel.swift Tests/PersonalRAGChecks.swift -o "$build_dir/ReaderChecks"
if [ "${1:-}" = "--shelf-roundtrip" ]; then
    node --experimental-strip-types Tests/shelf-desktop.mjs seed "$build_dir"
    node --experimental-strip-types --import ../scripts/offline-env.js Tests/rag-loopback.mjs "$build_dir"
    node --experimental-strip-types Tests/shelf-desktop.mjs verify "$build_dir"
elif [ "${1:-}" = "--pilot-roundtrip" ]; then
    shift
    mkdir "$build_dir/cloud"
    fixture="$(pwd)/../src/shared/cloud-pilot"
    cp "$fixture/pilot-v1.json" "$build_dir/cloud/"
    "$build_dir/ReaderChecks" --pilot-send "$build_dir/cloud" "$fixture" "$@"
    node --experimental-strip-types Tests/pilot-desktop.mjs "$build_dir/cloud" "$build_dir/desktop" "$@"
    "$build_dir/ReaderChecks" --pilot-receive "$build_dir/cloud" "$fixture"
else
    "$build_dir/ReaderChecks" "$@"
fi
