/** 限制 Pierre 的内容列宽。行号独占一列，超长标识符也能在正文列内折行。 */
export const DIFF_VIEW_CSS = `
:host {
  color-scheme: inherit;
  contain: inline-size;
  min-inline-size: 0;
  max-inline-size: 100%;
  --diffs-font-size: var(--size-code);
  --diffs-line-height: var(--line-code);
}

[data-overflow="wrap"] {
  --diffs-code-grid: var(--diffs-grid-number-column-width) minmax(0, 1fr);
  --diffs-scrollbar-gutter-override: 0px;
}

[data-overflow="wrap"] > [data-code] {
  min-inline-size: 0;
  max-inline-size: 100%;
  overflow: clip;
}

[data-overflow="wrap"] [data-line] {
  word-break: normal;
  overflow-wrap: anywhere;
}
`;
