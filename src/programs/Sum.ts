import {
    Field,
    Gadgets,
    Group,
    MerkleTree,
    MerkleWitness,
    Poseidon,
    Provable,
    SelfProof,
    Struct,
    ZkProgram,
} from 'o1js';
import { Utils } from '@auxo-dev/auxo-libs';
import { getOffset } from '../libs/curve.js';
import {
    CHUNK_SIZE,
    ChunkHashes,
    EncryptedTotal,
    GROUP_SIZE,
    MAX_CHUNKS,
    MAX_GROUPS,
    hashPoints,
    range,
} from '../libs/vector.js';
import { Tally } from '../storages/RequestStorage.js';
import { Collection, ENTRIES_PER_BATCH, Submission } from './Encryption.js';

export {
    GroupSum,
    QueueSum,
    SumState,
    SumProgram,
    SumProof,
    Total,
    TotalProgram,
    TotalProof,
    proveSum,
    mergeSums,
    proveTotal,
    verifyTotal,
};

const GROUP_LEVELS = 6;

const GROUPS_PER_CHUNK = CHUNK_SIZE / GROUP_SIZE;

/**
 * Coordinates of a group's R, then its M
 */
const POINT_FIELDS = 4 * GROUP_SIZE;

/**
 * Fields of a submission. Its points were already checked when it was queued.
 */
const RawSubmission = Provable.Array(Field, Submission.sizeInFields());

/**
 * Sums of the entries of one group
 */
class GroupSum extends Struct({
    // Number of entries
    count: Field,
    // Coordinates of R and M, each point includes the offset
    points: Provable.Array(Field, POINT_FIELDS),
}) {
    static empty(): GroupSum {
        return new GroupSum({
            count: Field(0),
            points: Utils.toCoordinates(
                range(2 * GROUP_SIZE).map(() => getOffset())
            ).map((e) => e.toConstant()),
        });
    }

    hash(): Field {
        return Poseidon.hashWithPrefix('dkg-group-sum', [
            this.count,
            ...this.points,
        ]);
    }

    /**
     * @param isUsed 1 to add the entry, 0 to ignore it
     */
    add(points: Field[], isUsed: Field): GroupSum {
        let entry = Utils.toPoints(points);
        return new GroupSum({
            count: this.count.add(isUsed).seal(),
            points: Utils.toCoordinates(
                Utils.toPoints(this.points).map((e, i) =>
                    Utils.selectPoint(
                        isUsed.equals(1),
                        e.addNonZero(entry[i]),
                        e
                    )
                )
            ),
        });
    }

    /**
     * Sums without the offset, zero if there are no entries
     */
    toPoints(): { R: Group[]; M: Group[] } {
        let minusOffset = getOffset().neg();
        let points = Utils.toPoints(this.points).map((e) =>
            e.addNonZero(minusOffset, true)
        );
        return {
            R: points.slice(0, GROUP_SIZE),
            M: points.slice(GROUP_SIZE),
        };
    }
}

let emptyHash: Field | undefined;
const getEmptyHash = () => (emptyHash ??= GroupSum.empty().hash());

let emptyRoot: Field | undefined;
const getEmptyRoot = () =>
    (emptyRoot ??= calculateGroupsRoot(range(MAX_GROUPS).map(getEmptyHash)));

/**
 * Root of all groups. The last leaf of the tree is never used.
 */
const calculateGroupsRoot = (hashes: Field[]) =>
    Utils.calculateSubtreeRoot([...hashes, getEmptyHash()], GROUP_LEVELS).root;

class GroupWitness extends MerkleWitness(GROUP_LEVELS + 1) {}

class SumState extends Struct({
    actionState: Field,
    // Root of the sums of all groups
    groups: Field,
}) {
    assertEquals(other: SumState) {
        this.actionState.assertEquals(other.actionState, 'Incorrect order');
        this.groups.assertEquals(other.groups, 'Incorrect sums');
    }
}

/**
 * Entries of a submission, see the order of fields in Submission and Entry
 */
function parseSubmission(fields: Field[]) {
    let [count, ...rest] = fields;
    let size = rest.length / ENTRIES_PER_BATCH;
    return {
        count,
        entries: range(ENTRIES_PER_BATCH).map((i) => {
            let [, group, ...points] = rest.slice(i * size, (i + 1) * size);
            return { group, points };
        }),
    };
}

/**
 * Add the entries of a submission, which has to be the next queued action
 */
function processSubmission(
    state: SumState,
    submission: Field[],
    sums: GroupSum[],
    witnesses: GroupWitness[]
): SumState {
    let { count, entries } = parseSubmission(submission);
    let groups = state.groups;
    Utils.lengthMask(count, ENTRIES_PER_BATCH).forEach((isUsed, i) => {
        let { group, points } = entries[i];
        // Unused entries do not change the first group
        witnesses[i].calculateIndex().assertEquals(group, 'Incorrect group');
        witnesses[i]
            .calculateRoot(sums[i].hash())
            .assertEquals(groups, 'Incorrect sums');
        groups = witnesses[i].calculateRoot(sums[i].add(points, isUsed).hash());
    });
    return new SumState({
        actionState: Utils.updateActionState(state.actionState, [submission]),
        groups,
    });
}

const stepInputs = [
    RawSubmission,
    Provable.Array(GroupSum, ENTRIES_PER_BATCH),
    Provable.Array(GroupWitness, ENTRIES_PER_BATCH),
] as const;

/**
 * Add up queued entries. Each proof covers one submission after the previous
 * ones. Proofs of different parts can be generated in parallel and merged.
 * Verifying a proof adds about 10000 rows, so `next` exceeds 2^15 rows. It is
 * still faster than a separate proof that has to be merged.
 */
const SumProgram = ZkProgram({
    name: 'dkg-sum',
    // State before all submissions
    publicInput: SumState,
    // State after all submissions
    publicOutput: SumState,
    methods: {
        first: {
            privateInputs: [...stepInputs],
            async method(
                state: SumState,
                submission: Field[],
                sums: GroupSum[],
                witnesses: GroupWitness[]
            ) {
                return {
                    publicOutput: processSubmission(
                        state,
                        submission,
                        sums,
                        witnesses
                    ),
                };
            },
        },
        next: {
            privateInputs: [SelfProof, ...stepInputs],
            async method(
                state: SumState,
                earlierProof: SelfProof<SumState, SumState>,
                submission: Field[],
                sums: GroupSum[],
                witnesses: GroupWitness[]
            ) {
                earlierProof.verify();
                state.assertEquals(earlierProof.publicInput);
                return {
                    publicOutput: processSubmission(
                        earlierProof.publicOutput,
                        submission,
                        sums,
                        witnesses
                    ),
                };
            },
        },
        merge: {
            privateInputs: [SelfProof, SelfProof],
            async method(
                state: SumState,
                first: SelfProof<SumState, SumState>,
                second: SelfProof<SumState, SumState>
            ) {
                first.verify();
                second.verify();
                state.assertEquals(first.publicInput);
                new SumState(first.publicOutput).assertEquals(
                    second.publicInput
                );
                return { publicOutput: second.publicOutput };
            },
        },
    },
});

class SumProof extends ZkProgram.Proof(SumProgram) {}

/**
 * Sums of all groups, arranged in the chunks of a request
 */
class Total extends Struct({
    // Root of the sums of all groups, which connects it to a sum proof
    groups: Field,
    // Each group has no entries, or at least this many
    minimum: Field,
    chunks: Field,
    // Hashes of all chunks, see Tally
    encryptedR: Field,
    encryptedM: Field,
}) {}

/**
 * Finish the sum of a queue: arrange groups in chunks, and check the number of
 * entries. It is only needed once for each total. It has almost 2^16 rows, so
 * it can not verify the sum proof itself, see verifyTotal.
 */
const TotalProgram = ZkProgram({
    name: 'dkg-total',
    publicOutput: Total,
    methods: {
        arrange: {
            privateInputs: [Field, Field, Provable.Array(GroupSum, MAX_GROUPS)],
            async method(minimum: Field, chunks: Field, sums: GroupSum[]) {
                Gadgets.rangeCheck32(minimum);

                let R: Field[] = [];
                let M: Field[] = [];
                Utils.lengthMask(chunks, MAX_CHUNKS).forEach((e, i) => {
                    let isUsed = e.equals(1);
                    let points = sums
                        .slice(i * GROUPS_PER_CHUNK, (i + 1) * GROUPS_PER_CHUNK)
                        .map((sum) => {
                            let isEmpty = sum.count.equals(0);
                            isEmpty
                                .or(isUsed)
                                .assertTrue('Unused chunk is not empty');
                            // Not in range if there are too few entries,
                            // because both numbers are small
                            Gadgets.rangeCheck32(
                                Utils.select(
                                    isEmpty,
                                    Field(0),
                                    sum.count.sub(minimum).seal()
                                )
                            );
                            return sum.toPoints();
                        });
                    let hash = (e: Group[]) =>
                        Provable.if(isUsed, hashPoints(e), Field(0));
                    R.push(hash(points.flatMap((e) => e.R)));
                    M.push(hash(points.flatMap((e) => e.M)));
                });
                return {
                    publicOutput: new Total({
                        groups: calculateGroupsRoot(sums.map((e) => e.hash())),
                        minimum,
                        chunks,
                        encryptedR: ChunkHashes.from(R).hash(),
                        encryptedM: ChunkHashes.from(M).hash(),
                    }),
                };
            },
        },
    },
});

class TotalProof extends ZkProgram.Proof(TotalProgram) {}

/**
 * Verify the total of a queue, in a contract's method. The caller has to check
 * all returned values: the total includes the submissions between both action
 * states, for example up to a closing marker.
 * @param collection Collection of all entries in the queue
 */
function verifyTotal(
    collection: Collection,
    sumProof: SumProof,
    totalProof: TotalProof
): { start: Field; end: Field; minimum: Field; tally: Tally } {
    sumProof.verify();
    totalProof.verify();
    let { publicInput: before, publicOutput: after } = sumProof;
    let total = totalProof.publicOutput;
    before.groups.assertEquals(getEmptyRoot(), 'Sums do not start from zero');
    after.groups.assertEquals(total.groups, 'Incorrect sums');
    // Number of chunks is groups / GROUPS_PER_CHUNK, rounded up
    let unused = total.chunks.mul(GROUPS_PER_CHUNK).sub(collection.groups);
    unused.assertLessThan(
        Field(GROUPS_PER_CHUNK),
        'Incorrect number of chunks'
    );
    return {
        start: before.actionState,
        end: after.actionState,
        minimum: total.minimum,
        tally: new Tally({
            key: collection.key,
            chunks: total.chunks,
            encryptedR: total.encryptedR,
            encryptedM: total.encryptedM,
        }),
    };
}

/**
 * Off-chain sums of a queue, built from its actions
 */
class QueueSum {
    readonly sums = range(MAX_GROUPS).map(() => GroupSum.empty());
    private readonly tree = new MerkleTree(GROUP_LEVELS + 1);

    /**
     * @param actionState Action state before the first submission
     */
    constructor(private actionState: Field) {
        this.tree.fill(range(2 ** GROUP_LEVELS).map(getEmptyHash));
    }

    get state(): SumState {
        return new SumState({
            actionState: this.actionState,
            groups: this.tree.getRoot(),
        });
    }

    /**
     * Add the next submission
     * @returns Inputs for its proof
     */
    add(submission: Submission) {
        let fields = Submission.toFields(submission);
        let { count, entries } = parseSubmission(fields);
        let sums: GroupSum[] = [];
        let witnesses: GroupWitness[] = [];
        entries.forEach(({ group, points }, i) => {
            let index = Number(group);
            if (index >= MAX_GROUPS) throw new Error('Incorrect group!');
            sums.push(this.sums[index]);
            witnesses.push(
                new GroupWitness(this.tree.getWitness(BigInt(index)))
            );
            if (i >= Number(count)) return;
            this.sums[index] = this.sums[index].add(points, Field(1));
            this.tree.setLeaf(BigInt(index), this.sums[index].hash());
        });
        this.actionState = Utils.updateActionState(this.actionState, [fields]);
        return { fields, sums, witnesses };
    }

    /**
     * @param groups Number of groups in the collected vectors
     */
    toTotal(groups: number): EncryptedTotal {
        let points = this.sums.slice(0, groups).map((e) => e.toPoints());
        return new EncryptedTotal(
            points.flatMap((e) => e.R),
            points.flatMap((e) => e.M)
        );
    }
}

/**
 * Prove the sum of consecutive submissions. Anyone can do it with public data.
 * To split the work, give each part the sums of all submissions before it, and
 * combine the results with mergeSums.
 * @param queue Sums before these submissions, updated by this function
 */
async function proveSum(
    queue: QueueSum,
    submissions: Submission[]
): Promise<SumProof> {
    let start = queue.state;
    let proof: SumProof | undefined;
    for (let submission of submissions) {
        let { fields, sums, witnesses } = queue.add(submission);
        let result = proof
            ? await SumProgram.next(start, proof, fields, sums, witnesses)
            : await SumProgram.first(start, fields, sums, witnesses);
        proof = result.proof as SumProof;
    }
    if (!proof) throw new Error('Missing submissions!');
    return proof;
}

/**
 * Combine the proofs of two consecutive parts of a queue
 */
async function mergeSums(first: SumProof, second: SumProof): Promise<SumProof> {
    let { proof } = await SumProgram.merge(first.publicInput, first, second);
    return proof as SumProof;
}

/**
 * Arrange and prove the total of a queue. It does not need the sum proof, so
 * both can be generated in parallel.
 * @param queue Sums after all submissions
 * @param minimum Smallest number of entries in a group that is not empty
 * @param groups Number of groups in the collected vectors
 */
async function proveTotal(
    queue: QueueSum,
    { minimum, groups }: { minimum: number; groups: number }
): Promise<{ proof: TotalProof; total: EncryptedTotal }> {
    let total = queue.toTotal(groups);
    let { proof } = await TotalProgram.arrange(
        Field(minimum),
        Field(total.chunks),
        queue.sums
    );
    return { proof: proof as TotalProof, total };
}
