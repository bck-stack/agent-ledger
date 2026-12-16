import { createElement, Fragment, isValidElement } from 'react';

/**
 * Cells for a UI Kit DynamicTable. The table calls a cell's component itself instead of letting React render it, so that
 * component's state would belong to the table, and the page would crash as soon as the number of rows changed (an
 * approval, a filter). A fragment around the content keeps each cell's state its own.
 */
export const cellsOf = (values) => values.map((content, i) => ({
  key: String(i),
  content: isValidElement(content) ? createElement(Fragment, null, content) : content,
}));
