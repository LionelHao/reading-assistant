/** Narrow host view of the JavaScriptCore scope contract. */
declare const reading: {
  scope(question: string): 'selection' | 'current' | 'other' | 'shelf' | 'projects' | 'all';
  explicitScope(question: string): 'selection' | 'current' | 'shelf' | 'projects' | null;
};
export = reading;
