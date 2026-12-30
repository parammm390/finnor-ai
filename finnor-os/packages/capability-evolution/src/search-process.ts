/** Bounded ordinary computation; registered structural limits are not OS quotas. */
import { Step, Problem } from "./decision";
import { Rule, Bindings, Table, Shape, Answer, Term, type Analysis } from "./analysis";
import { z } from "zod";
import { Example, Program } from './planner-skills';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { CanonicalAllocationProblem } from '@finnor/shared-types';
import { canonical } from '../../governed-execution/src/protocol';
import { fault, type AllocationMethod } from './contracts';
import type { runAllocationMethod } from './search';
let live = 0;
export async function runAllocationMethodProcess(problem: CanonicalAllocationProblem, payload: AllocationMethod, options: {
    deadlineAt: number;
    maxExpansions: number;
}): Promise<ReturnType<typeof runAllocationMethod>> {
    if (live >= 2)
        fault('S8_SEARCH_CONCURRENCY_BOUND', 429);
    const remaining = Math.floor(options.deadlineAt - performance.now());
    if (remaining < 1 || remaining > 30000)
        fault('S8_SEARCH_WALL_BOUND');
    const input = canonical({ problem, payload, maxExpansions: options.maxExpansions, wallMs: remaining });
    if (Buffer.byteLength(input) > 8 * 1024 * 1024)
        fault('S8_SEARCH_INPUT_BOUND', 413);
    const result = await allocationChild(input, options.deadlineAt);
    if (result.schema !== 'finnor.s8.allocation-search-result.v1')
        throw Error('S8_SEARCH_RESULT_SCHEMA');
    return result;
}

/** The same two-slot S8 boundary, with a smaller frame and a fixed syscall-
 * isolated interpreter. Only the closed integer projection crosses stdin. */
export async function runPlannerMethodProcess(raw: Example, program: unknown, deadlineAt: number, signal?: AbortSignal): Promise<unknown> {
    const example = Example.parse(raw);
    const input = canonical({ ...example, program: program === null ? null : Program.parse(program) });
    if (Buffer.byteLength(input) > 4096 || !Number.isFinite(deadlineAt) || process.platform !== 'linux')
        fault('S8_METHOD_BOUND_OR_ISOLATION_UNAVAILABLE');
    signal?.throwIfAborted();
    return isolatedFrame(input, performance.now() + Math.min(1000, deadlineAt - Date.now()), signal);
}

async function runFrame(value: unknown, deadlineAt: number, signal?: AbortSignal) {
    const frame = canonical(value);
    if (Buffer.byteLength(frame) > 196608 || !Number.isFinite(deadlineAt) || process.platform !== "linux")
        fault("S8_METHOD_BOUND_OR_ISOLATION_UNAVAILABLE");
    signal?.throwIfAborted();
    return isolatedFrame(frame, performance.now() + Math.min(1000, deadlineAt - Date.now()), signal);
}

// Closed, numeric programs. Zero indexes the unit constant. The only
// possible extension is one previously learned scalar, never a callable.
const factor = z.number().int().min(0).max(7);
const marginProgram = z.strictObject({
    hinge: z.tuple([factor.min(1), z.number().int().min(-1e12).max(1e12),
        z.number().int().min(-1e9).max(1e9).refine(n => n !== 0)]).optional(),
    scale: z.number().int().min(1).max(1e6),
    terms: z.array(z.tuple([z.number().int().min(-1e9).max(1e9).refine(n => n !== 0), factor, factor])).min(1).max(12),
});
export type MarginProgram = z.infer<typeof marginProgram>;
const coordinates = z.array(z.number().int().min(-1e12).max(1e12)).min(1).max(6);

function checkedMargin(program: MarginProgram, width: number) {
    const result = marginProgram.parse(program);
    if (result.hinge && (result.hinge[0] > width || result.terms.some(t=>t[1] !== 0))) throw Error("MARGIN_HINGE");
    const keys = new Set<string>();
    for (const [, i, j] of result.terms) {
        const key = i + "/" + j;
        if (i > j || j > width || keys.has(key)) throw Error("MARGIN_OPERAND");
        keys.add(key);
    }
    return result;
}

export async function deriveMargin(rows: number[][], parent: MarginProgram | null, deadline: number) {
    const samples = z.array(z.array(z.number().int().min(-7e12).max(7e12)).min(2).max(7)).min(32).max(256).parse(rows);
    const width = samples[0]!.length - 1;
    if (!samples.every(row => row.length === width + 1)) throw Error("MARGIN_WIDTH");
    const value = await runFrame({ kind: "derive_margin", rows: samples, parent: parent && checkedMargin(parent, width) }, deadline);
    const fit = z.strictObject({ attempts: z.array(z.number().int().min(2).max(28)).max(8), program: marginProgram.nullable() }).parse(value);
    if (fit.program) checkedMargin(fit.program, width + Number(!!parent));
    return fit;
}

export async function predictMargin(vectors: number[][], program: MarginProgram, parent: MarginProgram | null, deadline: number) {
    const inputs = z.array(coordinates).min(1).max(256).parse(vectors);
    const width = inputs[0]!.length;
    if (!inputs.every(row => row.length === width)) throw Error("MARGIN_WIDTH");
    const value = await runFrame({ kind: "predict_margin", vectors: inputs,
        program: checkedMargin(program, width + Number(!!parent)), parent: parent && checkedMargin(parent, width) }, deadline);
    return z.string().length(inputs.length).regex(/^[+0-]+$/).parse(value);
}

export async function inducePartition(train: NonNullable<Table["classification"]>["train"], deadlineAt: number) {
    const validated = Table.shape.classification.unwrap().shape.train.parse(train);
    const value = await runFrame({ kind: "partition", train: validated }, deadlineAt);
    return z.object({ rule: Rule.nullable(), solutions: z.number().int().positive().max(3),
        visited: z.number().int().min(1).max(7) }).strict().parse(value);
}

export async function induceExpression(train: NonNullable<Table["examples"]>["train"], deadlineAt: number) {
    const validated = Table.shape.examples.unwrap().shape.train.parse(train);
    const value = await runFrame({ kind: "induce", train: validated }, deadlineAt);
    return z.object({ program: z.array(Term).max(5), solutions: z.number().int().nonnegative(),
        visited: z.number().int().min(1).max(432) }).strict().parse(value);
}

const contender = z.enum(["identity", "delete", "parent", "reuse", "balanced", "nested"]);
const tournament = z.object({
    program: z.array(Term).max(7), solutions: z.number().int().min(0).max(23481),
    visited: z.number().int().min(1).max(23481), winner: contender.nullable(),
    rivals: z.array(z.object({ family: contender, program: z.array(Term).min(1).max(7),
        misses: z.number().int().min(0).max(12) }).strict()).min(3).max(6),
}).strict();
export type Tournament = z.infer<typeof tournament>;

export async function evolveExpression(train: NonNullable<Table["examples"]>["train"], deadlineAt: number) {
    const samples = Table.shape.examples.unwrap().shape.train.parse(train);
    return tournament.parse(await runFrame({ kind: "successors", train: samples }, deadlineAt));
}

export async function synthesizeDecision(input: Problem, deadlineAt: number) {
    const problem = Problem.parse(input);
    if (problem.steps.length) fault("S8_UNTRUSTED_PROGRAM");
    const solution = await runFrame({ kind: "synthesize", problem }, deadlineAt);
    if (!solution) fault("S8_UNSUPPORTED_PRIMITIVE");
    return z.object({ steps: z.array(Step).min(1).max(8), visited:z.number().int().min(1).max(64),
        solutions:z.literal(1) }).strict().parse(solution);
}

export async function runAnalysisProcess(table: Table, analysis: Analysis, deadlineAt: number, signal?: AbortSignal) {
    const { records, lookup, decision } = Table.parse(table);
    const output = await runFrame({ kind: "analyze", shape: Shape.parse(analysis.shape),
        bindings: Bindings.parse(analysis.bindings), records, ...(decision && { decision }), ...(lookup && { lookup }) }, deadlineAt, signal);
    if (decision && "states" in decision) {
        // Wire references are data only. Reject unknown references or extra
        // fields, then validate the expanded schema and independently reprice.
        const ids = [null, ...decision.strategies.map(a=>a.id), ...decision.probes.map(p=>p.id)];
        const reference = (i:unknown) => {
            if (typeof i !== "number" || !Number.isInteger(i) || i < 0 || i >= ids.length) throw Error("S8_BAD_REFERENCE");
            return ids[i];
        };
        const wire = z.object({policy:z.object({nodes:z.array(z.array(z.unknown()).max(9)).max(19)}).loose()}).loose().parse(output);
        const nodes = wire.policy.nodes.map(row=>{
            if (row.length !== 7 && row.length !== 9) throw Error("S8_BAD_ROW");
            const [path, kind, id, day, weightBps, costMinor, score, fallback, gain] = row;
            return {path, kind, id:reference(id), day, weightBps, costMinor, score,
                    ...(row.length===9 && {fallback:reference(fallback),gain})};
        });
        return Answer.parse({...wire,policy:{...wire.policy,nodes}});
    }
    return Answer.parse(output);
}

// The supervisor reads only the wake pipe. A fresh child installs the kernel
// filter before it reads the sole request. No request bytes enter the parent
// interpreter or survive in a heap reused for another Work.
const workerFile = fileURLToPath(new URL("./planner-worker.py", import.meta.url));
const idle = new Set<Supervisor>();
const maxFrame = 4096;
class Supervisor {
    readonly process = spawn('/usr/bin/python3', ['-I', '-S', '-B', workerFile, '--fork'], {
        env: Object.create(null), cwd: '/', detached: true, stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
    });
    readonly closed = new Promise<void>(resolve => this.process.once("close", () => resolve()));
    private readonly wake = this.process.stdio[3] as import("node:stream").Writable;
    private timer?: ReturnType<typeof setTimeout>;
    private failed?: (error: Error) => void;
    private dead = false;
    private readonly retire = () => this.stop(Error("S8_IDLE"));

    // Idle interpreters contain only the pre-request interpreter image.
    // Let a short-lived CLI exit immediately while a server can amortize
    // startup across a burst of independent decisions.
    private setIdle(value: boolean) {
        if (value) {
            idle.add(this);
            process.once("beforeExit", this.retire);
        } else {
            idle.delete(this);
            process.off("beforeExit", this.retire);
        }
        const method = value ? "unref" : "ref";
        this.process[method]();
        for (const pipe of [this.wake, this.process.stdin!, this.process.stdout!])
            (pipe as import("node:net").Socket)[method]();
    }

    constructor(readonly source: Buffer) {
        const crash = () => this.stop(Error('S8_SEARCH_PROCESS_FAILURE'));
        this.process.once('error', crash);
        this.process.once('close', crash);
        for (const stream of [this.wake, this.process.stdin!, this.process.stdout!]) stream.on('error', crash);
    }

    stop(error: Error) {
        if (this.dead) return;
        this.dead = true;
        clearTimeout(this.timer);
        this.setIdle(false);
        // The supervisor ignores SIGTERM while its sandbox child takes
        // the default disposition. Give waitpid a chance to reap that child.
        const { pid, exitCode, signalCode } = this.process;
        if (pid && exitCode === null && signalCode === null) {
            this.wake.end();
            this.process.stdin!.destroy();
            const kill = (signal: NodeJS.Signals) => {
                if (this.process.exitCode !== null || this.process.signalCode !== null) return;
                try { process.kill(-pid, signal); } catch { this.process.kill(signal); }
            };
            if (this.failed) kill("SIGTERM");
            const fallback = setTimeout(() => kill("SIGKILL"), 100);
            void this.closed.then(() => clearTimeout(fallback));
        }
        this.failed?.(error);
    }

    request(input: string, deadline: number, signal?: AbortSignal) {
        this.setIdle(false);
        clearTimeout(this.timer);
        return new Promise<unknown>((resolve, reject) => {
            const cancel = () => this.stop(Error('S8_METHOD_CANCELLED'));
            let buffer = Buffer.alloc(0);
            const cleanup = () => {
                clearTimeout(this.timer);
                this.failed = undefined;
                signal?.removeEventListener("abort", cancel);
                this.process.stdout!.off('data', receive);
            };
            this.failed = error => { cleanup(); reject(error); };
            const receive = (chunk: Buffer) => {
                if (performance.now() >= deadline) return this.stop(Error('S8_SEARCH_WALL_DEADLINE'));
                if (chunk.length + buffer.length > maxFrame + 1) return this.stop(Error('S8_SEARCH_OUTPUT_BOUND'));
                buffer = Buffer.concat([buffer, chunk]);
                // Only the supervisor writes the delimiter, after waitpid
                // confirms the sandbox exited normally.
                if (buffer.at(-1) !== 10) return;
                let result;
                try { result = JSON.parse(buffer.toString("utf8")); }
                catch { return this.stop(Error('S8_SEARCH_PROCESS_FAILURE')); }
                cleanup();
                this.setIdle(true);
                this.timer = setTimeout(this.retire, 10_000);
                this.timer.unref();
                resolve(result);
            };
            this.process.stdout!.on('data', receive);
            this.timer = setTimeout(() => this.stop(Error('S8_SEARCH_WALL_DEADLINE')), Math.max(1, deadline - performance.now()));
            signal?.addEventListener('abort', cancel, { once: true });
            if (signal?.aborted) return cancel();
            if (performance.now() >= deadline) return this.stop(Error('S8_SEARCH_WALL_DEADLINE'));
            this.wake.write('!');
            this.process.stdin!.write(input + "\n");
        });
    }
}

/** Allow a short-lived process to drain the interpreter pool before exit. */
export async function drainIdleInterpreters() {
    await Promise.all([...idle].map(worker => {
        worker.stop(Error("S8_IDLE"));
        return worker.closed;
    }));
}

async function isolatedFrame(input: string, deadline: number, signal?: AbortSignal) {
    if (live >= 2) fault('S8_SEARCH_CONCURRENCY_BOUND', 429);
    if (deadline <= performance.now()) fault('S8_SEARCH_WALL_BOUND');
    if (input.includes("\n")) fault('S8_METHOD_BOUND_OR_ISOLATION_UNAVAILABLE');
    const source = readFileSync(workerFile);
    for (const worker of idle) if (!source.equals(worker.source)) worker.stop(Error("S8_RELEASE_CHANGED"));
    const supervisor = idle.values().next().value ?? new Supervisor(source);
    live++;
    try { return await supervisor.request(input, deadline, signal); }
    finally {
        // A cancellation must not free a slot while its process is still
        // being reaped. Rejections themselves still meet the wall deadline.
        if (idle.has(supervisor)) live--;
        else void supervisor.closed.then(() => { live--; });
    }
}

async function allocationChild(input: string, deadlineAt: number) {
    if (live >= 2) fault('S8_SEARCH_CONCURRENCY_BOUND', 429);
    if (deadlineAt <= performance.now()) fault('S8_SEARCH_WALL_BOUND');
    if (live + idle.size >= 2) idle.values().next().value?.stop(Error("S8_SLOT_RECLAIMED"));
    live++;
    return new Promise<ReturnType<typeof JSON.parse>>((ok, fail) => {
        const child = spawn(process.execPath, ['--import=tsx', fileURLToPath(new URL('./search-worker.mts', import.meta.url))], { env: { NODE_ENV: 'production', PATH: process.env.PATH, TMPDIR: process.env.TMPDIR }, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '', stderr = '', error: Error | null = null, settled = false;
        const abort = (e: Error) => {
            if (error)
                return;
            error = e;
            child.kill('SIGKILL');
        };
        const timer = setTimeout(() => abort(Error('S8_SEARCH_WALL_DEADLINE')), Math.max(1, deadlineAt - performance.now()));
        child.stdout!.on('data', b => {
            if (error)
                return;
            stdout += b;
            if (Buffer.byteLength(stdout) > 2 * 1024 * 1024)
                abort(Error('S8_SEARCH_OUTPUT_BOUND'));
        });
        child.stderr!.on('data', b => {
            if (stderr.length < 4096)
                stderr += b.toString().slice(0, 4096 - stderr.length);
        });
        child.once('error', abort);
        child.stdin!.once('error', abort);
        child.once('close', (code, exitSignal) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            live--;
            if (error) {
                fail(error);
                return;
            }
            if (code !== 0 || exitSignal) {
                fail(Error('S8_SEARCH_PROCESS_FAILURE:' + code + ':' + exitSignal));
                return;
            }
            try {
                const result = JSON.parse(stdout);
                ok(result);
            }
            catch (e) {
                fail(e);
            }
        });
        child.stdin!.end(input);
    });
}
