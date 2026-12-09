#!/bin/sh
# Exercise the shared native implementations on an Apple silicon Mac.
set -eu
cd "$(dirname "$0")/.."
build_dir=$(mktemp -d -t reading-ios-check)
trap 'rm -rf "$build_dir"' EXIT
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
compile -D READER_CHECKS ReadingAssistant/Document.swift ReadingAssistant/ArticleReader.swift ReadingAssistant/ModelClient.swift ReadingAssistant/PromptCatalog.swift \
    ReadingAssistant/ScannedMarks.swift ReadingAssistant/SelectionViews.swift ReadingAssistant/ReadingStyle.swift ReadingAssistant/CloudPilot.swift ReadingAssistant/CloudShelf.swift ReadingAssistant/OfflineRAG.swift Tests/ReaderChecks.swift -o "$build_dir/ReaderChecks"
if [ "${1:-}" = "--shelf-roundtrip" ]; then
    node --experimental-strip-types Tests/shelf-desktop.mjs seed "$build_dir"
    "$build_dir/ReaderChecks" --shelf-roundtrip "$build_dir/cloud"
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
