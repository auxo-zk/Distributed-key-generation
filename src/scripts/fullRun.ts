import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Group, Mina, PrivateKey, Scalar, setBackend } from 'o1js';
import {
    BatchRecord,
    CHUNK_SIZE,
    Collection,
    CombinationProgram,
    Committee,
    CommitteeContract,
    CommitteeRegistryContract,
    DealingProgram,
    DecryptionProgram,
    DecryptionResult,
    EncryptedTotal,
    Encryption,
    EncryptionBatchProgram,
    EncryptionProgram,
    FoldProgram,
    GROUP_SIZE,
    KeyTree,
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
import { ChainRecorder } from '../tests/helpers/chain.js';
import { TestCommittee, TestRegistry } from '../tests/helpers/committee.js';
import { TestRequest, TestRequestRegistry } from '../tests/helpers/request.js';
import { TestRequester, UseCase } from '../tests/helpers/requester.js';

/**
 * Complete run with real proofs on a local network: generate keys, collect
 * encrypted vectors, decrypt their total and read it in another contract.
 * One process does not have enough memory for all programs, so each stage is a
 * process that verifies all earlier transactions again.
 * Usage: npm run scripts --name=fullRun.js
 * To continue from a stage: node build/node/src/scripts/fullRun.js <folder> <stage>
 */
const N = 3;
const T = 2;

const KEY = 0;
const GROUPS = 10; // 2 chunks

/**
 * Submissions of [group, values]
 */
const VECTORS: [number, bigint[]][][] = [
    [
        [0, [1n, 2n]],
        [9, [5n]],
        [0, [3n, 0n, 7n]],
    ],
    [
        [9, [6n]],
        [0, [10n]],
    ],
];

const EXPECTED: { [index: number]: bigint } = {
    0: 14n,
    1: 2n,
    2: 7n,
    3: 0n,
    [9 * GROUP_SIZE]: 11n,
};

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
    decrypt,
    read,
};

type Stage = keyof typeof STAGES;

const STAGE_NAMES = Object.keys(STAGES) as Stage[];

class Run {
    readonly keys: Keys;
    committee!: TestCommittee;
    chain!: ChainRecorder;

    constructor(readonly folder: string, readonly stage: Stage) {
        let keys = JSON.parse(fs.readFileSync(this.file('keys.json'), 'utf8'));
        this.keys = Object.fromEntries(
            ACCOUNTS.map((e) => [e, PrivateKey.fromBase58(keys[e])])
        ) as Keys;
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
                accounts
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

    async time<T>(name: string, call: () => Promise<T>): Promise<T> {
        let start = performance.now();
        let result = await call();
        let seconds = (performance.now() - start) / 1000;
        console.log(`${name}: ${seconds.toFixed(1)} s`);
        fs.appendFileSync(
            this.file(`${this.stage}.times`),
            `${JSON.stringify({ name, seconds })}\n`
        );
        return result;
    }

    async compile(programs: { compile: () => Promise<unknown> }[]) {
        await this.time('Compile', async () => {
            for (let program of programs) await program.compile();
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
            T,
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
    test: TestRequester,
    collection: Collection
): Promise<{ total: EncryptedTotal; tally: Tally }> {
    let { queue, submissions } = await fetchSubmissions(
        test.contract.address,
        collection.hash()
    );
    let sums = new QueueSum(queue);
    submissions.forEach((e) => sums.add(e));
    let total = sums.toTotal(GROUPS);
    return { total, tally: Tally.from(KEY, total) };
}

async function generateKeys(run: Run) {
    let { committee, keys } = run;
    await run.compile([
        DealingProgram,
        FoldProgram,
        SettlementProgram,
        CommitteeContract,
        CommitteeRegistryContract,
    ]);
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
    await run.compile([
        RequestRegistryContract,
        EncryptionProgram,
        EncryptionBatchProgram,
        SumProgram,
        TotalProgram,
        RequesterContract,
        UseCase,
    ]);
    await run.time('Deploy use case, requester and request', async () => {
        await test.request.registry.deploy();
        await test.deploy();
    });
    let collection = await run.time('Start', () => test.start(KEY, GROUPS));
    for (let vectors of VECTORS) {
        let encryptions: Encryption[] = [];
        for (let [group, values] of vectors)
            encryptions.push(
                await run.time('User: prove encryption', () =>
                    test.encrypt(collection, group, values)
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
        proveTotal(sums, { minimum: test.minimumEntries, groups: GROUPS })
    );
    await run.time('Publish total', () =>
        test.publish(collection, { start, sumProof, totalProof })
    );
}

async function decrypt(run: Run) {
    let test = await run.restore();
    let { request } = test;
    let { total, tally } = await fetchTotal(
        test,
        test.getCollection(KEY, GROUPS)
    );
    await run.compile([
        ResponseProgram,
        QueueProgram,
        CombinationProgram,
        DecryptionProgram,
        RequestContract,
    ]);
    await run.time('Open request', () => request.open(tally));
    // Any T members are enough
    for (let member of [2, 0])
        for (let chunk of range(total.chunks)) {
            let response = await run.time('Member: prove response', () =>
                request.createResponse(member, chunk, total)
            );
            await run.time('Server: submit response', () =>
                request.submit(...response)
            );
        }
    let { proof, values } = await run.time('Server: prove decryption', () =>
        request.prove(total)
    );
    checkValues(values);
    await run.time('Finalize request', () => request.finalize(proof, values));
}

async function read(run: Run) {
    let test = await run.restore();
    let { tally } = await fetchTotal(test, test.getCollection(KEY, GROUPS));
    let { storage, contract } = test.request;
    let events = await contract.fetchEvents();
    let { event } = events.find((e) => e.type === 'finalized')!;
    let { record, values } = event.data as unknown as {
        record: RequestRecord;
        values: PackedValues;
    };
    values = new PackedValues(values);
    storage.set(KEY, new RequestRecord(record));
    let chunks = Math.ceil((GROUPS * GROUP_SIZE) / CHUNK_SIZE);

    await run.compile([EncryptionProgram, EncryptionBatchProgram, UseCase]);
    await run.time('Read result in the use case', () =>
        test.read(tally, storage.getResult(KEY, values, chunks))
    );
    let expected = DecryptionResult.hashValues(values, chunks).hash();
    test.useCase.result.get().assertEquals(expected);
    checkValues(values);
}

function checkValues(values: PackedValues) {
    values.toValues().forEach((value, i) => {
        if (value !== (EXPECTED[i] ?? 0n))
            throw new Error(`Incorrect value at ${i}: ${value}`);
    });
    console.log('All values are correct');
}

async function runStage(folder: string, stage: Stage) {
    setBackend('native');
    let run = new Run(folder, stage);
    await run.start();
    await STAGES[stage](run);
    let memory = process.resourceUsage().maxRSS / 2 ** 20;
    console.log(`Largest memory use: ${memory.toFixed(1)} GB`);
}

function runAll(folder: string, from: Stage = STAGE_NAMES[0]) {
    if (!STAGE_NAMES.includes(from)) throw new Error('Unknown stage!');
    console.log(`Data of this run: ${folder}`);
    for (let stage of STAGE_NAMES.slice(STAGE_NAMES.indexOf(from))) {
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

async function main() {
    let [folder, stage, only] = process.argv.slice(2);
    if (only) return runStage(folder, stage as Stage);
    if (!folder) {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-full-run-'));
        let keys = ACCOUNTS.map((e) => [e, PrivateKey.random().toBase58()]);
        fs.writeFileSync(
            path.join(folder, 'keys.json'),
            JSON.stringify(Object.fromEntries(keys)),
            { mode: 0o600 }
        );
    }
    runAll(folder, stage as Stage | undefined);
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
