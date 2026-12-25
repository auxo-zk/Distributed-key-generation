import {
    AccountUpdate,
    Bool,
    Field,
    Gadgets,
    Group,
    Poseidon,
    Provable,
    Scalar,
    SelfProof,
    Struct,
    Void,
    ZkProgram,
} from 'o1js';
import { ECElGamal } from '@auxo-dev/auxo-libs';
import { INST_LIMITS } from '../constants.js';
import {
    CHUNK_SIZE,
    ChunkHashes,
    ChunkPoints,
    EncryptedTotal,
    MAX_CHUNKS,
    PackedValues,
    hashPacked,
    hashPoints,
    packValues,
    range,
    sum,
} from '../libs/vector.js';
import { Response } from './Response.js';

export {
    QUEUE_SIZE,
    calculateCoefficients,
    QueueOutput,
    QueueProgram,
    QueueProof,
    Combination,
    CombinationProgram,
    CombinationProof,
    Decryption,
    DecryptionProgram,
    DecryptionProof,
    proveDecryption,
    CombinationRunner,
    runCombinationJob,
};

const { scale } = ECElGamal.Lib;

const { MEMBER } = INST_LIMITS;

/**
 * Number of actions processed by a queue proof
 */
const QUEUE_SIZE = 400;

const gcd = (a: bigint, b: bigint): bigint =>
    b === 0n ? (a < 0n ? -a : a) : gcd(b, a % b);

/**
 * Lagrange coefficients at zero as integers with a common denominator.
 * They have at most 33 bits for all subsets of at most 15 of 20 members.
 * @param members Positions in the committee, which hold shares at position + 1
 */
function calculateCoefficients(members: number[]): {
    denominator: bigint;
    coefficients: bigint[];
} {
    let fractions = members.map((j) => {
        let [n, d] = members
            .filter((m) => m !== j)
            .reduce(
                ([n, d], m) => [n * BigInt(m + 1), d * BigInt(m - j)],
                [1n, 1n]
            );
        let factor = d < 0n ? -gcd(n, d) : gcd(n, d);
        return [n / factor, d / factor];
    });
    let denominator = fractions.reduce(
        (lcm, [, d]) => (lcm * d) / gcd(lcm, d),
        1n
    );
    return {
        denominator,
        coefficients: fractions.map(([n, d]) => (n * denominator) / d),
    };
}

/**
 * At most 33 bits are needed, by a group of 11 members
 */
const COEFFICIENT_BITS = 48;

function assertSmall(value: Field) {
    Gadgets.rangeCheck64(value);
    Gadgets.rangeCheck64(value.mul(1n << BigInt(64 - COEFFICIENT_BITS)).seal());
}

/**
 * Prove that coefficient / denominator is the Lagrange coefficient of a
 * selected member. Both sides are far below the field's order, so the equation
 * holds for integers, and also modulo the order of the curve.
 */
function verifyCoefficient(
    members: Bool[],
    member: Field,
    denominator: Field,
    coefficient: Field,
    isNegative: Bool
) {
    let isMember = members.map((_, m) => member.equals(m));
    sum(members.map((e, m) => e.and(isMember[m]).toField())).assertEquals(
        1,
        'Member is not selected'
    );
    let product = (getFactor: (m: number) => Field) =>
        members.reduce(
            (total, e, m) =>
                total
                    .mul(
                        Provable.if(
                            e.and(isMember[m].not()),
                            getFactor(m),
                            Field(1)
                        )
                    )
                    .seal(),
            Field(1)
        );
    assertSmall(coefficient);
    coefficient
        .mul(Provable.if(isNegative, Field(-1), Field(1)))
        .mul(product((m) => Field(m).sub(member)))
        .assertEquals(
            denominator.mul(product((m) => Field(m + 1))),
            'Incorrect coefficient'
        );
    return isMember;
}

class QueueOutput extends Struct({
    actionState: Field,
    // Hash chain of the selected responses to each chunk
    responses: ChunkHashes,
}) {}

class QueueActions extends Struct({
    hashes: Provable.Array(Field, QUEUE_SIZE),
    isUsed: Provable.Array(Bool, QUEUE_SIZE),
    // Chunk of each selected response, other values if it is not selected
    chunks: Provable.Array(Field, QUEUE_SIZE),
}) {}

const chain = (previous: Field, hash: Field) => Poseidon.hash([previous, hash]);

function processQueue(
    { actionState, responses }: QueueOutput,
    actions: QueueActions
) {
    let { hashes } = responses;
    for (let i = 0; i < QUEUE_SIZE; i++) {
        let hash = actions.hashes[i];
        let isUsed = actions.isUsed[i];
        let isSelected = hashes.map((_, c) =>
            actions.chunks[i].equals(c).and(isUsed)
        );
        let current = sum(hashes.map((e, c) => e.mul(isSelected[c].toField())));
        let next = chain(current, hash);
        hashes = hashes.map((e, c) => Provable.if(isSelected[c], next, e));
        actionState = Provable.if(
            isUsed,
            AccountUpdate.Actions.updateSequenceState(actionState, hash),
            actionState
        );
    }
    return {
        publicOutput: new QueueOutput({
            actionState,
            responses: new ChunkHashes({ hashes }),
        }),
    };
}

/**
 * Prove that responses are included in an action queue.
 * The first action state is not constrained: an action state is a hash of all
 * earlier actions, so only real actions can lead to the account's state.
 */
const QueueProgram = ZkProgram({
    name: 'dkg-queue',
    publicOutput: QueueOutput,
    methods: {
        first: {
            privateInputs: [Field, QueueActions],
            async method(actionState: Field, actions: QueueActions) {
                return processQueue(
                    new QueueOutput({
                        actionState,
                        responses: ChunkHashes.empty(),
                    }),
                    actions
                );
            },
        },
        next: {
            privateInputs: [SelfProof<Void, QueueOutput>, QueueActions],
            async method(
                earlierProof: SelfProof<Void, QueueOutput>,
                actions: QueueActions
            ) {
                earlierProof.verify();
                return processQueue(earlierProof.publicOutput, actions);
            },
        },
    },
});

class QueueProof extends ZkProgram.Proof(QueueProgram) {}

class Combination extends Struct({
    request: Field,
    chunk: Field,
    // Bit j is set if member j is selected, or already added
    members: Field,
    added: Field,
    denominator: Field,
    // Hash chain of the added responses
    responses: Field,
    // Hash of the points M
    encrypted: Field,
    // Hash of denominator * M minus the added responses
    sums: Field,
}) {}

/**
 * Combine the responses to a chunk. When all selected members are added, sums
 * are denominator * m * G
 */
const CombinationProgram = ZkProgram({
    name: 'dkg-combination',
    publicOutput: Combination,
    methods: {
        start: {
            privateInputs: [Field, Field, Field, Field, ChunkPoints],
            async method(
                request: Field,
                chunk: Field,
                members: Field,
                denominator: Field,
                encrypted: ChunkPoints
            ) {
                assertSmall(denominator);
                denominator.assertNotEquals(0);
                return {
                    publicOutput: new Combination({
                        request,
                        chunk,
                        members,
                        added: Field(0),
                        denominator,
                        responses: Field(0),
                        encrypted: encrypted.hash(),
                        sums: hashPoints(
                            encrypted.points.map((e) => scale(e, denominator))
                        ),
                    }),
                };
            },
        },
        add: {
            privateInputs: [
                SelfProof<Void, Combination>,
                ChunkPoints,
                Response,
                Field,
                Bool,
            ],
            async method(
                earlierProof: SelfProof<Void, Combination>,
                sums: ChunkPoints,
                response: Response,
                coefficient: Field,
                isNegative: Bool
            ) {
                earlierProof.verify();
                let state = earlierProof.publicOutput;
                sums.hash().assertEquals(state.sums);
                response.request.assertEquals(
                    state.request,
                    'Incorrect request'
                );
                response.chunk.assertEquals(state.chunk, 'Incorrect chunk');
                let isMember = verifyCoefficient(
                    state.members.toBits(MEMBER),
                    response.member,
                    state.denominator,
                    coefficient,
                    isNegative
                );
                let added = state.added.toBits(MEMBER);
                sum(
                    added.map((e, j) => e.and(isMember[j]).toField())
                ).assertEquals(0, 'Member is already added');

                let points = sums.points.map((e, i) => {
                    let term = scale(response.points[i], coefficient);
                    // Subtract positive terms
                    let y = Provable.if(isNegative, term.y, term.y.neg());
                    return e.add(Group.from(term.x, y));
                });
                return {
                    publicOutput: new Combination({
                        ...state,
                        added: Field.fromBits(
                            added.map((e, j) => e.or(isMember[j]))
                        ),
                        responses: chain(state.responses, response.hash()),
                        sums: hashPoints(points),
                    }),
                };
            },
        },
    },
});

class CombinationProof extends ZkProgram.Proof(CombinationProgram) {}

class Decryption extends Struct({
    request: Field,
    // Number of members combined for each chunk
    threshold: Field,
    // Number of decrypted chunks, from the first one
    chunks: Field,
    actionState: Field,
    responses: ChunkHashes,
    // Hashes of the points M and of the packed values
    encrypted: ChunkHashes,
    values: ChunkHashes,
}) {}

class ChunkValues extends Struct({
    values: Provable.Array(Field, CHUNK_SIZE),
}) {}

/**
 * Verify the values of the next chunk
 */
function decryptChunk(
    state: Decryption,
    combination: Combination,
    sums: ChunkPoints,
    { values }: ChunkValues
) {
    let { chunk, denominator } = combination;
    combination.request.assertEquals(state.request, 'Incorrect request');
    chunk.assertEquals(state.chunks, 'Incorrect chunk');
    combination.responses.assertEquals(
        state.responses.get(chunk),
        'Incorrect responses'
    );
    combination.added.assertEquals(combination.members, 'Missing members');
    sum(
        combination.members.toBits(MEMBER).map((e) => e.toField())
    ).assertEquals(state.threshold, 'Incorrect number of members');

    sums.hash().assertEquals(combination.sums);
    values.forEach((e, i) => {
        Gadgets.rangeCheck64(e);
        Group.generator
            .scale(e.mul(denominator).seal())
            .assertEquals(sums.points[i], 'Incorrect value');
    });
    return {
        publicOutput: new Decryption({
            ...state,
            chunks: state.chunks.add(1),
            encrypted: state.encrypted.set(chunk, combination.encrypted),
            values: state.values.set(chunk, hashPacked(packValues(values))),
        }),
    };
}

/**
 * Join the queue and the combinations of all chunks, and prove the values
 */
const DecryptionProgram = ZkProgram({
    name: 'dkg-decryption',
    publicOutput: Decryption,
    methods: {
        first: {
            privateInputs: [
                QueueProof,
                CombinationProof,
                ChunkPoints,
                ChunkValues,
                Field,
            ],
            async method(
                queue: QueueProof,
                combination: CombinationProof,
                sums: ChunkPoints,
                values: ChunkValues,
                threshold: Field
            ) {
                queue.verify();
                combination.verify();
                let state = new Decryption({
                    request: combination.publicOutput.request,
                    threshold,
                    chunks: Field(0),
                    actionState: queue.publicOutput.actionState,
                    responses: queue.publicOutput.responses,
                    encrypted: ChunkHashes.empty(),
                    values: ChunkHashes.empty(),
                });
                return decryptChunk(
                    state,
                    combination.publicOutput,
                    sums,
                    values
                );
            },
        },
        next: {
            privateInputs: [
                SelfProof<Void, Decryption>,
                CombinationProof,
                ChunkPoints,
                ChunkValues,
            ],
            async method(
                earlierProof: SelfProof<Void, Decryption>,
                combination: CombinationProof,
                sums: ChunkPoints,
                values: ChunkValues
            ) {
                earlierProof.verify();
                combination.verify();
                return decryptChunk(
                    earlierProof.publicOutput,
                    combination.publicOutput,
                    sums,
                    values
                );
            },
        },
    },
});

class DecryptionProof extends ZkProgram.Proof(DecryptionProgram) {}

const toMask = (members: number[]) =>
    Field(members.reduce((mask, e) => mask + (1n << BigInt(e)), 0n));

/**
 * Prove that a queue includes selected responses
 * @param selected Chunk of each selected action, by its position
 */
async function proveQueue(
    start: Field,
    hashes: Field[],
    selected: Map<number, number>
): Promise<QueueProof> {
    let proof: QueueProof | undefined;
    for (let i = 0; i < hashes.length; i += QUEUE_SIZE) {
        let positions = range(QUEUE_SIZE).map((e) => e + i);
        let actions = new QueueActions({
            hashes: positions.map((e) => hashes[e] ?? Field(0)),
            isUsed: positions.map((e) => Bool(e < hashes.length)),
            chunks: positions.map((e) => Field(selected.get(e) ?? MAX_CHUNKS)),
        });
        let result = proof
            ? await QueueProgram.next(proof, actions)
            : await QueueProgram.first(start, actions);
        proof = result.proof as QueueProof;
    }
    if (!proof) throw new Error('No responses!');
    return proof;
}

/**
 * Combine the responses of selected members to a chunk
 */
async function proveCombination(
    chunk: number,
    encrypted: ChunkPoints,
    responses: Response[]
): Promise<{ proof: CombinationProof; sums: ChunkPoints }> {
    let members = responses.map((e) => Number(e.member));
    let { denominator, coefficients } = calculateCoefficients(members);
    let { proof } = await CombinationProgram.start(
        responses[0].request,
        Field(chunk),
        toMask(members),
        Field(denominator),
        encrypted
    );
    let points = encrypted.points.map((e) => scale(e, Field(denominator)));
    for (let [i, response] of responses.entries()) {
        let isNegative = coefficients[i] < 0n;
        let coefficient = Field(
            isNegative ? -coefficients[i] : coefficients[i]
        );
        ({ proof } = await CombinationProgram.add(
            proof,
            new ChunkPoints({ points }),
            response,
            coefficient,
            Bool(isNegative)
        ));
        points = points.map((e, j) => {
            let term = scale(response.points[j], coefficient);
            return isNegative ? e.add(term) : e.sub(term);
        });
    }
    return {
        proof: proof as CombinationProof,
        sums: new ChunkPoints({ points }),
    };
}

/**
 * Run a job and return its result, both as text. Jobs only include public data,
 * so any computer can run them with runCombinationJob. Results are not trusted:
 * the final proof can not be generated with an incorrect one.
 * It has to be another process, because o1js can not prove concurrently in one.
 */
type CombinationRunner = (job: string) => Promise<string>;

/**
 * Prove the combination of a chunk, for proveDecryption in another process.
 * Only CombinationProgram has to be compiled.
 */
async function runCombinationJob(job: string): Promise<string> {
    let { chunk, encrypted, responses } = JSON.parse(job);
    let { proof, sums } = await proveCombination(
        chunk,
        new ChunkPoints(ChunkPoints.fromJSON(encrypted)),
        responses.map(
            (e: Parameters<typeof Response.fromJSON>[0]) =>
                new Response(Response.fromJSON(e))
        )
    );
    return JSON.stringify({
        proof: proof.toJSON(),
        sums: ChunkPoints.toJSON(sums),
    });
}

function startJobs(
    run: CombinationRunner,
    total: EncryptedTotal,
    responsesOf: Response[][]
): Promise<string>[] {
    let jobs = responsesOf.map((responses, chunk) =>
        run(
            JSON.stringify({
                chunk,
                encrypted: ChunkPoints.toJSON(total.M[chunk]),
                responses: responses.map((e) => Response.toJSON(e)),
            })
        )
    );
    // Errors are handled when each result is used
    jobs.forEach((e) => e.catch(() => undefined));
    return jobs;
}

async function readCombination(result: string) {
    let { proof, sums } = JSON.parse(result);
    return {
        proof: (await CombinationProof.fromJSON(proof)) as CombinationProof,
        sums: new ChunkPoints(ChunkPoints.fromJSON(sums)),
    };
}

/**
 * Prove the decryption of a request. Anyone can do it with public data.
 * @param request Number of the request, and threshold of the committee
 * @param total Encrypted vectors of the request
 * @param queue Actions of the request contract in order, and the action state
 * before the first one. Earlier requests can be left out
 * @param search Largest possible value, and a table for finding values. A
 * larger table makes it faster, see ECElGamal.Lib.createBabySteps()
 * @param run Proves the chunks in other processes. It is called for all chunks
 * at once, and has to limit how many run at the same time. By default, they are
 * proven one after the other in this process
 */
async function proveDecryption(
    request: { request: Field; threshold: number },
    total: EncryptedTotal,
    queue: { start: Field; actions: Field[][] },
    search: { max: bigint; table: ECElGamal.Lib.BabyStepTable },
    run?: CombinationRunner
): Promise<{ proof: DecryptionProof; values: PackedValues }> {
    let { threshold } = request;
    let responses = queue.actions.map((e) =>
        Response.fromFields(e)
    ) as Response[];
    // The first responses of enough members to each chunk
    let selected = new Map<number, number>();
    let responsesOf = range(total.chunks).map((chunk) => {
        let members = new Set<string>();
        return responses.filter((e, i) => {
            let member = e.member.toString();
            let isSelected =
                members.size < threshold &&
                e.request.equals(request.request).toBoolean() &&
                e.chunk.equals(chunk).toBoolean() &&
                !members.has(member);
            if (isSelected) {
                members.add(member);
                selected.set(i, chunk);
            }
            return isSelected;
        });
    });
    if (responsesOf.some((e) => e.length < threshold))
        throw new Error('Not enough responses!');

    let jobs = run && startJobs(run, total, responsesOf);

    // Skip the actions before the first selected response
    let hashes = queue.actions.map((e) => AccountUpdate.Actions.hash([e]));
    let first = Math.min(...selected.keys());
    let queueProof = await proveQueue(
        hashes
            .slice(0, first)
            .reduce(
                (state, e) =>
                    AccountUpdate.Actions.updateSequenceState(state, e),
                queue.start
            ),
        hashes.slice(first),
        new Map([...selected].map(([i, chunk]) => [i - first, chunk]))
    );

    let proof: DecryptionProof | undefined;
    let allValues: bigint[] = [];
    for (let [chunk, chosen] of responsesOf.entries()) {
        let combination = jobs
            ? await readCombination(await jobs[chunk])
            : await proveCombination(chunk, total.M[chunk], chosen);
        let { denominator } = combination.proof.publicOutput;
        let inverse = Scalar.from(1n).div(Scalar.from(denominator.toBigInt()));
        let values = ECElGamal.Lib.solve(
            combination.sums.points.map((e) => scale(e, inverse)),
            search.table,
            search.max
        );
        allValues.push(...values.map((e) => e.toBigInt()));
        let chunkValues = new ChunkValues({ values });
        let result = proof
            ? await DecryptionProgram.next(
                  proof,
                  combination.proof,
                  combination.sums,
                  chunkValues
              )
            : await DecryptionProgram.first(
                  queueProof,
                  combination.proof,
                  combination.sums,
                  chunkValues,
                  Field(threshold)
              );
        proof = result.proof as DecryptionProof;
    }
    return { proof: proof!, values: PackedValues.fromValues(allValues) };
}
