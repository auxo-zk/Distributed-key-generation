import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { Field, Group, Mina, PrivateKey, Scalar, setBackend } from 'o1js';
import { Utils } from '@auxo-dev/auxo-libs';
import { ProcessPool } from '@auxo-dev/auxo-libs/node';
import {
    BatchRecord,
    CombinationProgram,
    Committee,
    CommitteeContract,
    CommitteeRegistryContract,
    DealingProgram,
    DecryptionProgram,
    DecryptionProof,
    DecryptionResult,
    ENTRIES_PER_BATCH,
    EncryptedTotal,
    Encryption,
    EncryptionBatchProgram,
    EncryptionProgram,
    FoldProgram,
    GROUP_SIZE,
    KeyTree,
    MAX_GROUPS,
    PackedValues,
    QueueProgram,
    QueueSum,
    RequestContract,
    RequestRecord,
    RequestRegistryContract,
    RequesterContract,
    ReservationRecord,
    ResponseProgram,
    SettlementProgram,
    SumProgram,
    Tally,
    TotalProgram,
    fetchSubmissions,
    mergeSums,
    proveBatch,
    proveSum,
    proveTotal,
    range,
} from '../index.js';
import { INST_LIMITS } from '../constants.js';
import { ChainRecorder } from '../tests/helpers/chain.js';
import { TestCommittee, TestRegistry } from '../tests/helpers/committee.js';
import { TestRequest, TestRequestRegistry } from '../tests/helpers/request.js';
import { TestRequester, UseCase } from '../tests/helpers/requester.js';

/**
 * Complete run with real proofs on a local network: generate keys, collect
 * encrypted vectors, decrypt their total and read it in another contract.
 * One process does not have enough memory for all programs, so each stage is a
 * process that verifies all earlier transactions again.
 * Usage: npm run scripts --name="fullRun.js <size> <mode> <workers>"
 * - size: small (default) or full, which is the largest supported one
 * - mode: prove (default), or dry to check everything except proofs
 * - workers: number of processes that prove the decryption of chunks, each
 *   needs about 2 GB. By default, there are none
 * Times are saved in profiler/full-run-<stage>.md
 * To continue a run from a stage:
 * npm run scripts --name="fullRun.js <folder> <stage>"
 */
type Size = {
    N: number;
    T: number;
    // Number of groups in a vector
    groups: number;
    // Submissions of [group, values]
    submissions: [number, number[]][][];
};

const { MEMBER, THRESHOLD } = INST_LIMITS;

/**
 * Groups in all chunks, including the first and the last one
 */
const FULL_GROUPS = range(ENTRIES_PER_BATCH).map((i) =>
    Math.floor((i * (MAX_GROUPS - 1)) / (ENTRIES_PER_BATCH - 1))
);

const SIZES: { [name: string]: Size } = {
    small: {
        N: 3,
        T: 2,
        groups: 10, // 2 chunks
        submissions: [
            [
                [0, [1, 2]],
                [9, [5]],
                [0, [3, 0, 7]],
            ],
            [
                [9, [6]],
                [0, [10]],
            ],
        ],
    },
    full: {
        N: MEMBER,
        T: THRESHOLD,
        groups: MAX_GROUPS,
        submissions: range(2).map((i) =>
            FULL_GROUPS.map((group) => [
                group,
                // The use case limits the sum of each entry
                range(GROUP_SIZE).map((j) => (i + group + j) % 7),
            ])
        ),
    },
};

const KEY = 0;

const DECRYPTION_FILE = 'decryption.json';

const WORKER = fileURLToPath(new URL('combinationWorker.js', import.meta.url));

const ACCOUNTS = [
    'owner',
    'server',
    'committeeRegistry',
    'committee',
    'requestRegistry',
    'request',
    'requester',
    'useCase',
] as const;

type Keys = { [name in (typeof ACCOUNTS)[number]]: PrivateKey };

/**
 * Members keep their own secrets in practice. They are only shared by this
 * script, and all of them are random.
 */
type Secrets = { members: string[]; shares: string[][]; points: string[][][] };

const STAGES = {
    generateKeys,
    collect,
    respond,
    decrypt,
    read,
};

type Stage = keyof typeof STAGES;

const STAGE_NAMES = Object.keys(STAGES) as Stage[];

type Program = {
    compile: (options?: { proofsEnabled?: boolean }) => Promise<unknown>;
};

class Run {
    readonly keys: Keys;
    readonly size: Size;
    readonly isDry: boolean;
    readonly workers: number;
    readonly profiler: Utils.Profiler;
    committee!: TestCommittee;
    chain!: ChainRecorder;

    constructor(readonly folder: string, readonly stage: Stage) {
        let settings = JSON.parse(
            fs.readFileSync(this.file('settings.json'), 'utf8')
        );
        this.size = SIZES[settings.size];
        this.isDry = settings.isDry;
        this.workers = settings.workers;
        let { keys } = settings;
        this.keys = Object.fromEntries(
            ACCOUNTS.map((e) => [e, PrivateKey.fromBase58(keys[e])])
        ) as Keys;
        this.profiler = Utils.getProfiler(`full-run-${stage}`, fs.promises, {
            onRecord: ({ label, seconds }) => {
                console.log(`${label}: ${seconds.toFixed(1)} s`);
                // Kept even if a later step fails
                fs.appendFileSync(
                    this.file(`${stage}.times`),
                    `${JSON.stringify({ label, seconds })}\n`
                );
            },
        });
    }

    file(name: string) {
        return path.join(this.folder, name);
    }

    async start() {
        let index = STAGE_NAMES.indexOf(this.stage);
        fs.writeFileSync(this.file(`${this.stage}.times`), '');
        let accounts = [this.keys.owner, this.keys.server];
        this.chain = await this.time('Verify earlier transactions', () =>
            ChainRecorder.start(
                STAGE_NAMES.slice(0, index).map((e) => this.file(`${e}.txs`)),
                this.file(`${this.stage}.txs`),
                accounts,
                !this.isDry
            )
        );
        let registry = new TestRegistry(
            this.chain.network,
            this.keys.committeeRegistry,
            accounts.map((e) => Mina.TestPublicKey(e))
        );
        registry.send = (call, keys) =>
            this.chain.send(registry.server, call, keys);
        this.committee = new TestCommittee(registry, this.keys.committee);
        this.committee.slot = Math.max(this.chain.slot, this.committee.slot);
        this.committee.wait(1);
    }

    time<T>(label: string, call: () => Promise<T>): Promise<T> {
        return this.profiler.measure(label, call);
    }

    async compile(
        programs: Program[],
        contracts: { compile: () => Promise<unknown> }[]
    ) {
        let proofsEnabled = !this.isDry;
        await this.time('Compile', async () => {
            for (let program of programs)
                await program.compile({ proofsEnabled });
            if (this.isDry) return;
            for (let contract of contracts) await contract.compile();
        });
    }

    /**
     * Restore the committee's data from its events
     */
    async restore(): Promise<TestRequester> {
        let { committee, keys } = this;
        let secrets = JSON.parse(
            fs.readFileSync(this.file('secrets.json'), 'utf8')
        ) as Secrets;
        let points = secrets.points.map((e) =>
            e.map(([x, y]) => Group.from(x, y))
        );
        committee.registry.storage.append(committee.contract.address);
        committee.secretKeys = secrets.members.map((e) => Scalar.from(e));
        committee.committee = Committee.fromKeys(
            this.size.T,
            committee.secretKeys.map((e) => Group.generator.scale(e))
        );
        let tree = new KeyTree(points);
        let events = [...(await committee.contract.fetchEvents())].reverse();
        for (let { type, event } of events) {
            let data = event.data as unknown;
            if (type === 'finalized')
                committee.storage.addBatch(data as BatchRecord, tree);
            if (type === 'reserved')
                committee.storage.addReservation(data as ReservationRecord);
        }
        let request = new TestRequest(
            new TestRequestRegistry(committee, keys.requestRegistry),
            secrets.shares.map((e) => e.map((share) => Scalar.from(share))),
            tree,
            keys.request
        );
        return new TestRequester(request, 2, keys.useCase, keys.requester);
    }
}

/**
 * The total and its tally, only from public data
 */
async function fetchTotal(
    { size: { groups } }: Run,
    test: TestRequester
): Promise<{ total: EncryptedTotal; tally: Tally }> {
    let { queue, submissions } = await fetchSubmissions(
        test.contract.address,
        test.getCollection(KEY, groups).hash()
    );
    let sums = new QueueSum(queue);
    submissions.forEach((e) => sums.add(e));
    let total = sums.toTotal(groups);
    return { total, tally: Tally.from(KEY, total) };
}

async function generateKeys(run: Run) {
    let { committee, keys } = run;
    let { N, T } = run.size;
    await run.compile(
        [DealingProgram, FoldProgram, SettlementProgram],
        [CommitteeContract, CommitteeRegistryContract]
    );
    await run.time('Create registry and committee', async () => {
        await committee.registry.deploy();
        await committee.registry.register(committee.key);
        await committee.setCommittee(N, T);
        await committee.open();
    });
    for (let member of range(N)) {
        let dealing = await run.time('Member: prove dealing', () =>
            committee.createDealing(member)
        );
        await run.time('Server: submit dealing', async () => {
            committee.dealings.push(await committee.submit(...dealing));
        });
    }
    await run.time('Close batch', () => committee.close());
    let settlement = await run.time('Server: prove settlement', async () =>
        committee.settle(await committee.fetchActions())
    );
    let tree = settlement.keys;
    if (!tree) throw new Error('Missing keys!');
    await run.time('Finalize batch', () =>
        committee.finalize(settlement.proof, tree!)
    );
    if (!committee.checkKeys(committee.dealings, tree.points))
        throw new Error('Incorrect shares!');
    await run.time('Reserve key', () =>
        committee.reserve(keys.request.toPublicKey(), 1, [committee.owner.key])
    );
    let secrets: Secrets = {
        members: committee.secretKeys.map((e) => e.toBigInt().toString()),
        shares: committee
            .getShares(committee.dealings)
            .map((e) => e.map((share) => share.toBigInt().toString())),
        points: tree.points.map((e) =>
            e.map(({ x, y }) => [x.toString(), y.toString()])
        ),
    };
    fs.writeFileSync(run.file('secrets.json'), JSON.stringify(secrets), {
        mode: 0o600,
    });
}

async function collect(run: Run) {
    let test = await run.restore();
    let { groups } = run.size;
    await run.compile(
        [EncryptionProgram, EncryptionBatchProgram, SumProgram, TotalProgram],
        [RequestRegistryContract, RequesterContract, UseCase]
    );
    await run.time('Deploy use case, requester and request', async () => {
        await test.request.registry.deploy();
        await test.deploy();
    });
    let collection = await run.time('Start', () => test.start(KEY, groups));
    for (let vectors of run.size.submissions) {
        let encryptions: Encryption[] = [];
        for (let [group, values] of vectors)
            encryptions.push(
                await run.time('User: prove encryption', () =>
                    test.encrypt(collection, group, values.map(BigInt))
                )
            );
        let { batch, proof } = await run.time(
            `Server: prove batch of ${vectors.length}`,
            () => proveBatch(encryptions)
        );
        run.committee.wait(1);
        await run.time('Server: submit batch', () =>
            run.committee.send(() => test.useCase.submit(batch, proof))
        );
    }
    await run.time('Stop', () => test.stop());

    let { start, queue, submissions } = await fetchSubmissions(
        test.contract.address,
        collection.hash()
    );
    let sums = new QueueSum(queue);
    let sumProof = await run.time('Server: prove sums', async () => {
        let proofs = [];
        for (let submission of submissions)
            proofs.push(await proveSum(sums, [submission]));
        let [first, ...others] = proofs;
        for (let proof of others) first = await mergeSums(first, proof);
        return first;
    });
    let { proof: totalProof } = await run.time('Server: prove total', () =>
        proveTotal(sums, { minimum: test.minimumEntries, groups })
    );
    await run.time('Publish total', () =>
        test.publish(collection, { start, sumProof, totalProof })
    );
}

const REQUEST_PROGRAMS = [
    ResponseProgram,
    QueueProgram,
    CombinationProgram,
    DecryptionProgram,
];

async function respond(run: Run) {
    let test = await run.restore();
    let { N, T } = run.size;
    let { request } = test;
    let { total, tally } = await fetchTotal(run, test);
    await run.compile(REQUEST_PROGRAMS, [RequestContract]);
    await run.time('Open request', () => request.open(tally));
    // Any T members are enough
    for (let member of range(T).map((e) => N - 1 - e)) {
        // A slot for each response would exceed the window
        run.committee.wait(1);
        for (let chunk of range(total.chunks)) {
            let [points, proof] = await run.time('Member: prove response', () =>
                request.createResponse(member, chunk, total)
            );
            await run.time('Server: submit response', () =>
                run.committee.send(() =>
                    request.contract.respond(points, proof)
                )
            );
        }
    }
}

async function decrypt(run: Run) {
    let test = await run.restore();
    let { request } = test;
    let { total } = await fetchTotal(run, test);
    await run.compile(REQUEST_PROGRAMS, [RequestContract]);
    // It takes long, so it is not repeated if a later step fails
    let file = run.file(DECRYPTION_FILE);
    if (!fs.existsSync(file)) {
        let pool = run.workers
            ? new ProcessPool(WORKER, run.workers)
            : undefined;
        let { proof, values } = await run.time('Server: prove decryption', () =>
            request.prove(total, pool?.run)
        );
        pool?.stop();
        let fields = values.fields.map((e) => e.toString());
        fs.writeFileSync(
            file,
            JSON.stringify({ proof: proof.toJSON(), fields })
        );
    }
    let saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    let proof = (await DecryptionProof.fromJSON(
        saved.proof
    )) as DecryptionProof;
    let values = new PackedValues({
        fields: saved.fields.map((e: string) => Field(e)),
    });
    checkValues(run, values);
    await run.time('Finalize request', () => request.finalize(proof, values));
}

async function read(run: Run) {
    let test = await run.restore();
    let { tally } = await fetchTotal(run, test);
    let { storage, contract } = test.request;
    let events = await contract.fetchEvents();
    let { event } = events.find((e) => e.type === 'finalized')!;
    let { record, values } = event.data as unknown as {
        record: RequestRecord;
        values: PackedValues;
    };
    values = new PackedValues(values);
    storage.set(KEY, new RequestRecord(record));
    let chunks = Number(tally.chunks);

    await run.compile([EncryptionProgram, EncryptionBatchProgram], [UseCase]);
    await run.time('Read result in the use case', () =>
        test.read(tally, storage.getResult(KEY, values, chunks))
    );
    let expected = DecryptionResult.hashValues(values, chunks).hash();
    test.useCase.result.get().assertEquals(expected);
    checkValues(run, values);
}

/**
 * Compare a result with the sum of all submitted values
 */
function checkValues({ size }: Run, result: PackedValues) {
    let values = result.toValues();
    let expected = values.map(() => 0n);
    for (let [group, entries] of size.submissions.flat())
        entries.forEach((e, i) => {
            expected[group * GROUP_SIZE + i] += BigInt(e);
        });
    values.forEach((value, i) => {
        if (value !== expected[i])
            throw new Error(`Incorrect value at ${i}: ${value}`);
    });
    console.log('All values are correct');
}

async function runStage(folder: string, stage: Stage) {
    setBackend('native');
    let run = new Run(folder, stage);
    await run.start();
    await STAGES[stage](run);
    // Times without proofs are not useful
    if (!run.isDry) await run.profiler.store();
    let memory = process.resourceUsage().maxRSS / 2 ** 20;
    console.log(`Largest memory use: ${memory.toFixed(1)} GB`);
}

function runAll(folder: string, from: string = STAGE_NAMES[0]) {
    let index = STAGE_NAMES.indexOf(from as Stage);
    if (index < 0) throw new Error('Unknown stage!');
    console.log(`Data of this run: ${folder}`);
    // The saved decryption belongs to earlier responses
    if (index < STAGE_NAMES.indexOf('decrypt'))
        fs.rmSync(path.join(folder, DECRYPTION_FILE), { force: true });
    for (let stage of STAGE_NAMES.slice(index)) {
        console.log(`\n${stage}`);
        let { status } = spawnSync(
            process.execPath,
            [process.argv[1], folder, stage, 'only'],
            { stdio: 'inherit' }
        );
        if (status !== 0) throw new Error(`Failed: ${stage}`);
    }
    console.log('\nThe full run is complete');
}

function createFolder(size: string, isDry: boolean, workers: number): string {
    let folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-full-run-'));
    let keys = Object.fromEntries(
        ACCOUNTS.map((e) => [e, PrivateKey.random().toBase58()])
    );
    fs.writeFileSync(
        path.join(folder, 'settings.json'),
        JSON.stringify({ size, isDry, workers, keys }),
        { mode: 0o600 }
    );
    return folder;
}

async function main() {
    let [first = 'small', second, third] = process.argv.slice(2);
    if (third === 'only') return runStage(first, second as Stage);
    if (!(first in SIZES)) return runAll(first, second);
    if (![undefined, 'prove', 'dry'].includes(second))
        throw new Error('Unknown mode!');
    let isDry = second === 'dry';
    let workers = Number(third ?? 0);
    if (!Number.isInteger(workers) || workers < 0 || (isDry && workers))
        throw new Error('Invalid number of workers!');
    runAll(createFolder(first, isDry, workers));
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
