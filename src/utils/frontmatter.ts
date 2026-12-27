// Edits one property inside a note's frontmatter. The body is never touched.

/** Quotes a value unless YAML would read it back as written. */
export function yamlValue(value: string): string {
	const unsafe = /^[[\]{}#&*!|>'"%@`,]|^[-?:](\s|$)|:(\s|$)|\s#|[\r\n\t]/.test(value);
	return unsafe ? JSON.stringify(value) : value;
}

/** Inside `[a, b]`, commas and brackets also end a plain value. */
const flowValue = (value: string): string => (/[,[\]{}]/.test(value) ? JSON.stringify(value) : yamlValue(value));

/** Splits the inside of an inline list, keeping quoted and bracketed items whole. */
function splitFlow(body: string): string[] {
	const items: string[] = [];
	let item = '';
	let quote = '';
	let depth = 0;
	for (let i = 0; i < body.length; i++) {
		const char = body.charAt(i);
		if (quote) {
			if (char === '\\' && quote === '"') item += char + body.charAt(++i);
			else {
				item += char;
				if (char === quote) quote = '';
			}
			continue;
		}
		if ((char === '"' || char === '\'') && /(^|[[{,])\s*$/.test(item)) quote = char;
		if (char === '[' || char === '{') depth++;
		if (char === ']' || char === '}') depth--;
		if (char === ',' && depth === 0) {
			items.push(item);
			item = '';
		} else item += char;
	}
	items.push(item);
	return items.map((part) => part.trim()).filter(Boolean);
}

const unquote = (item: string): string => item.replace(/^(["'])(.*)\1$/, '$2');

/** Replaces the lines of `key` (its first line and any list or indented lines) with `render`'s. */
function editProperty(content: string, key: string, render: (rest: string, more: string[], found: boolean) => string[]): string {
	const open = /^---\r?\n/.exec(content)?.[0];
	const close = /\r?\n---[ \t]*(?=\r?\n|$)/g;
	close.lastIndex = 3;
	const end = open ? close.exec(content)?.index : undefined;
	if (open === undefined || end === undefined) {
		return editProperty(`---\n---\n\n${content}`, key, render);
	}
	const eol = open.endsWith('\r\n') ? '\r\n' : '\n';
	const lines = end > open.length ? content.slice(open.length, end).split(/\r?\n/) : [];
	const start = lines.findIndex((line) => line === `${key}:` || line.startsWith(`${key}: `) || line.startsWith(`${key}:\t`));
	if (start < 0) {
		lines.unshift(...render('', [], false));
	} else {
		let next = start + 1;
		while (next < lines.length && /^([ \t]+\S|-(\s|$))/.test(lines[next] ?? '')) next++;
		const rest = (lines[start] ?? '').slice(key.length + 1).trim();
		lines.splice(start, next - start, ...render(rest, lines.slice(start + 1, next), true));
	}
	const after = content.slice(end).replace(/^\r?\n/, '');
	return `${open}${lines.join(eol)}${eol}${after}`;
}

export function setText(content: string, key: string, value: string): string {
	return editProperty(content, key, () => [`${key}: ${yamlValue(value)}`]);
}

/** Adds items to a list property, keeping what it already holds and the style it was written in. */
export function setList(content: string, key: string, added: string[]): string {
	return editProperty(content, key, (rest, more, found) => {
		const inline = rest.startsWith('[') && !/^\[\[[^\]]*\]\]$/.test(rest);
		let existing: string[];
		if (inline) {
			const text = [rest, ...more].join(' ');
			existing = splitFlow(text.slice(1, text.lastIndexOf(']')));
		} else if (rest && !rest.startsWith('#')) {
			existing = [rest];
		} else {
			existing = more.flatMap((line) => /^[ \t]*-[ \t]+(.+)$/.exec(line)?.[1]?.trim() ?? []);
		}
		const seen = new Set(existing.map(unquote));
		const fresh = [...new Set(added)].filter((item) => !seen.has(item));
		if (inline || !found) {
			return [`${key}: [${[...existing, ...fresh.map(flowValue)].join(', ')}]`];
		}
		return [`${key}:`, ...[...existing, ...fresh.map(yamlValue)].map((item) => `  - ${item}`)];
	});
}
