/** Narrow host view of the JavaScriptCore scope contract. */
declare const reading: {
  projectFile(path: string): boolean;
  filterBooks<T extends { kind: string; title: string }>(question: string, books: T[], mode: string): T[];
  filterProjects(question: string, projects: string[]): string[];
  scope(question: string): 'selection' | 'current' | 'other' | 'shelf' | 'projects' | 'all';
  explicitScope(question: string): 'selection' | 'current' | 'shelf' | 'projects' | null;
};
export = reading;
