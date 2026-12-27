import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setList, setText } from '../src/utils/frontmatter.ts';
import { localDate } from '../src/utils/local-date.ts';

test('unindented lists are kept', () => {
  assert.equal(setList('---\ntags:\n- a\nx: 1\n---\n', 'tags', ['b']), '---\ntags:\n  - a\n  - b\nx: 1\n---\n');
  assert.equal(setText('---\ntags:\n- a\nx: 1\n---\n', 'tags', 'b'), '---\ntags: b\nx: 1\n---\n');
});

test('the body is left alone', () => {
  const note = '---\nx: 1\n---\nproject: see below\ntags: [a]\n';
  assert.equal(setText(note, 'project', 'Home'), '---\nproject: Home\nx: 1\n---\nproject: see below\ntags: [a]\n');
  assert.equal(setList(note, 'tags', ['b']), '---\ntags: [b]\nx: 1\n---\nproject: see below\ntags: [a]\n');
});

test('values YAML would misread are quoted', () => {
  assert.equal(setText('---\nk:\n---\n', 'k', '#urgent'), '---\nk: "#urgent"\n---\n');
  assert.equal(setText('---\nk:\n---\n', 'k', 'Phase 2: build'), '---\nk: "Phase 2: build"\n---\n');
  assert.equal(setText('---\nk:\n---\n', 'k', '[[Home]]'), '---\nk: "[[Home]]"\n---\n');
  assert.equal(setText('---\nk:\n---\n', 'k', 'https://a.b/c#d'), '---\nk: https://a.b/c#d\n---\n');
});

test('inline lists keep wikilinks and commas', () => {
  assert.equal(
    setList('---\nt: ["[[A]]", "b, c"]\n---\n', 't', ['[[E]]', '[[A]]']),
    '---\nt: ["[[A]]", "b, c", "[[E]]"]\n---\n',
  );
});

test('an empty property gets a block list, a missing one an inline list', () => {
  assert.equal(setList('---\ntags:\n---\n', 'tags', ['a']), '---\ntags:\n  - a\n---\n');
  assert.equal(setList('', 'tags', ['a']), '---\ntags: [a]\n---\n\n');
});

test('the date is local', () => {
  assert.equal(localDate(new Date(2026, 0, 5, 23, 30)), '2026-01-05');
  assert.equal(localDate(new Date(2026, 0, 5, 0, 30)), '2026-01-05');
});
