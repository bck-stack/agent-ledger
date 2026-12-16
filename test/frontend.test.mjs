import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cellsOf } from '../src/frontend/cells.js';

const require = createRequire(import.meta.url);
const { createElement, useState } = require('react');
const { DynamicTable } = require('../node_modules/@forge/react/out/components/dynamic-table.js');

test('a table leaves the state of its cells to React, so the number of rows can change', () => {
  let called = 0;
  const Clipped = ({ text }) => { called++; useState(false); return text; };
  const render = (texts) => DynamicTable({ rows: texts.map((t, i) => ({ key: String(i), cells: cellsOf([t, createElement(Clipped, { text: t })]) })) });
  render(['a', 'b']);
  render(['a']);
  assert.equal(called, 0, 'the table called a cell component inside its own render');
  // The same cell without the wrapper is called by the table itself; outside React that throws for the hook.
  assert.throws(() => DynamicTable({ rows: [{ key: '0', cells: [{ key: '0', content: createElement(Clipped, { text: 'a' }) }] }] }));
});
