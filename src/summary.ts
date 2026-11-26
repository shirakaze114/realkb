import { sha256Text } from "./embedder.ts";

export type SummarizeDocument = (input: {
	filename: string;
	chunks: ReadonlyArray<{ text: string }>;
	signal?: AbortSignal;
}) => Promise<string>;

const SEPARATOR = "\n\n";
const ABSTRACT_HEADING = /(?:^|\n)[ \t]*(?:abstract|摘要|要旨|概要)(?:[ \t]*[:：][ \t]*|[ \t]+[-–—][ \t]+|[ \t]*(?=\n|$))/iu;

function sampleEvenly(texts: string[], charBudget: number): string {
	const count = Math.min(texts.length, 24, Math.floor((charBudget + 2) / 3));
	if (count < 1) return "";
	const excerptLength = Math.floor((charBudget - (count - 1) * SEPARATOR.length) / count);
	return Array.from({ length: count }, (_, i) => {
		const index = Math.round((i * (texts.length - 1)) / Math.max(1, count - 1));
		return texts[index].slice(0, excerptLength);
	}).join(SEPARATOR);
}

/** Prefer a contiguous abstract (or the opening), then sample across the rest. */
export function sampleSummaryInput(chunks: ReadonlyArray<{ text: string }>, charBudget: number): string {
	if (charBudget < 1) return "";
	const texts = chunks.map(({ text }) => text.trim()).filter(Boolean);
	const totalLength = texts.reduce((length, text, i) => length + text.length + (i ? SEPARATOR.length : 0), 0);
	if (totalLength <= charBudget) return texts.join(SEPARATOR);

	// Check the early chunks for an explicit abstract, including after title pages.
	const abstractIndex = texts.slice(0, 24).findIndex((text) => ABSTRACT_HEADING.test(text));
	const start = Math.max(0, abstractIndex);
	const frontBudget = Math.ceil(charBudget * 0.4);
	let front = "";
	let next = start;
	while (next < texts.length && front.length < frontBudget) {
		const text = texts[next];
		const excerpt = next === abstractIndex ? text.slice(text.search(ABSTRACT_HEADING)).trimStart() : text;
		front = (front ? front + SEPARATOR + excerpt : excerpt).slice(0, frontBudget);
		next++;
	}

	const rest = sampleEvenly([...texts.slice(0, start), ...texts.slice(next)], charBudget - front.length - SEPARATOR.length);
	return rest ? front + SEPARATOR + rest : front;
}

export function summaryEmbeddingKey(text: string): string {
	return sha256Text(`summary:${text}`);
}
