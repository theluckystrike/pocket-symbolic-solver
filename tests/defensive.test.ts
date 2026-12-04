import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from 'obsidian-test-mocks/obsidian';
import PocketSymbolicSolverPlugin, { equationFromSelection } from '../src/main';
import { insertBlockBelow } from '../src/modal';
import type { SolverReply, SolverRequest } from '../src/protocol';
import { SolverRunner, sanitizeTimeoutMs, timeoutMessage, type WorkerLike } from '../src/runner';
import { addHistory, normalizeData, searchHistory, upsertByName } from '../src/settings';
import { noteAfter, parseParams, parseTable, solveEquation, substituteTable } from '../src/solve';
import manifest from '../manifest.json';

afterEach(() => {
	vi.useRealTimers();
});

describe('defensive input handling (BOM, CRLF, nullish, NaN)', () => {
	it('strips UTF-8 BOM and normalizes CRLF/CR in equationFromSelection', () => {
		expect(equationFromSelection('\uFEFF$$\r\nF = m * a\r\n$$')).toBe('F = m * a');
		expect(equationFromSelection('\uFEFF$v=u+a*t\r$')).toBe('v=u+a*t');
		expect(equationFromSelection(null as unknown as string)).toBe('');
		expect(equationFromSelection(undefined as unknown as string)).toBe('');
	});

	it('solves equations with UTF-8 BOM and CRLF', () => {
		const res = solveEquation('\uFEFFF = m * a\r\n', '\uFEFFa\r\n');
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.symbol).toBe('a');
	});

	it('handles nullish inputs in solveEquation without throwing', () => {
		expect(solveEquation(null as unknown as string, 'x')).toEqual({ ok: false, error: 'Type an equation' });
		expect(solveEquation('x=1', null as unknown as string)).toEqual({ ok: false, error: 'Type one symbol, for example x' });
	});

	it('parses tables and params with UTF-8 BOM and CRLF line endings', () => {
		const table = parseTable('\uFEFFF, m\r\n10, 2\r\n9, 3\r\n');
		expect(table).toEqual({ header: ['F', 'm'], rows: [['10', '2'], ['9', '3']] });
		expect(parseParams('\uFEFFF=10\r\nm=2\r\n')).toEqual({ F: '10', m: '2' });
		expect(parseTable(null as unknown as string)).toEqual({ header: [], rows: [] });
	});

	it('rejects empty solutions list in substituteTable', () => {
		expect(substituteTable('F=m*a', 'a', [], ['F', 'm'], [['10', '2']])).toEqual({
			ok: false,
			error: 'No solutions to evaluate',
		});
	});

	it('guards noteAfter against NaN, negative, inverted, and out-of-bounds offsets', () => {
		const note = 'F=m*a';
		expect(noteAfter(note, Number.NaN, 5, 'a', 'insert')).toBe(note);
		expect(noteAfter(note, 0, Number.NaN, 'a', 'insert')).toBe(note);
		expect(noteAfter(note, -1, 5, 'a', 'insert')).toBe(note);
		expect(noteAfter(note, 4, 2, 'a', 'insert')).toBe(note);
		expect(noteAfter(note, 0, 99, 'a', 'insert')).toBe(note);
	});
});

describe('defensive settings and history normalization', () => {
	it('drops history entries with NaN or Infinity timestamps', () => {
		const d = normalizeData({
			history: [
				{ equation: 'x=1', symbol: 'x', result: '$$x = 1$$', at: Number.NaN },
				{ equation: 'x=2', symbol: 'x', result: '$$x = 2$$', at: Number.POSITIVE_INFINITY },
				{ equation: 'x=3', symbol: 'x', result: '$$x = 3$$', at: 12345 },
			],
		});
		expect(d.history).toEqual([{ equation: 'x=3', symbol: 'x', result: '$$x = 3$$', at: 12345 }]);
	});

	it('guards searchHistory against nullish queries and non-finite max limits', () => {
		const entry = { equation: 'F=m*a', symbol: 'a', result: '$$a = \\frac{F}{m}$$', at: 1 };
		expect(searchHistory([entry], null as unknown as string)).toEqual([entry]);
		expect(addHistory([], entry, Number.NaN)).toEqual([]);
		expect(upsertByName([], { name: 'Force' }, -5)).toEqual([]);
	});
});

describe('defensive SolverRunner and lifecycle guards', () => {
	it('sanitizes NaN and non-positive timeouts', () => {
		expect(sanitizeTimeoutMs(Number.NaN)).toBe(5000);
		expect(sanitizeTimeoutMs(0)).toBe(5000);
		expect(sanitizeTimeoutMs(-100)).toBe(5000);
		expect(timeoutMessage(Number.NaN)).toBe('The solve took longer than 5 seconds and was stopped');
	});

	it('resolves pending requests when postMessage or terminate throws', async () => {
		let terminated = false;
		const brokenWorker: WorkerLike = {
			onmessage: null,
			onerror: null,
			postMessage(_msg: SolverRequest) {
				throw new Error('postMessage failed');
			},
			terminate() {
				terminated = true;
				throw new Error('already terminated');
			},
		};
		const runner = new SolverRunner(() => brokenWorker, 1000);
		const res = await runner.solve('x=1', 'x');
		expect(res).toEqual({ ok: false, error: 'The solver stopped with an error' });
		expect(terminated).toBe(true);
	});

	it('ignores malformed worker messages without throwing', async () => {
		vi.useFakeTimers();
		let onmsg: ((ev: MessageEvent<SolverReply>) => void) | null = null;
		const worker: WorkerLike = {
			get onmessage() {
				return onmsg;
			},
			set onmessage(fn) {
				onmsg = fn;
			},
			onerror: null,
			postMessage() {
				// Emit malformed event before timing out.
				onmsg?.({ data: null } as unknown as MessageEvent<SolverReply>);
			},
			terminate() {
				// noop
			},
		};
		const runner = new SolverRunner(() => worker, 1000);
		const p = runner.solve('x=1', 'x');
		await vi.advanceTimersByTimeAsync(1000);
		expect(await p).toEqual({ ok: false, error: timeoutMessage(1000) });
	});

	it('guards insertBlockBelow on empty editor and out-of-bounds cursor', () => {
		let replaced = false;
		insertBlockBelow(
			{
				getCursor: () => ({ line: 5, ch: 0 }),
				getLine: () => '',
				lineCount: () => 0,
				replaceRange: () => {
					replaced = true;
				},
			},
			'| a |\n| --- |\n| 1 |',
		);
		expect(replaced).toBe(false);
	});

	it('closes openModal and clears state in onunload', () => {
		const app = App.createConfigured__({ files: {} });
		const plugin = new PocketSymbolicSolverPlugin(app as never, manifest as never);
		let closed = false;
		plugin.openModal = {
			close: () => {
				closed = true;
			},
		} as never;
		plugin.onunload();
		expect(closed).toBe(true);
		expect(plugin.openModal).toBeNull();
		expect(plugin.pro).toBeNull();
	});
});
