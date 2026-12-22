import { installHighlights, highlightEntry } from './workspace.js';
const ui = installHighlights(window.readingAssistant);
if (ui) {
  for (const target of ['.home-toolbar .reader-actions', '.reader-toolbar .reader-tools']) {
    document.querySelector(target)?.prepend(highlightEntry('book'));
  }
}
