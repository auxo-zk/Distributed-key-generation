import { AccountUpdate, Bool, Field, Group, Reducer, Scalar } from 'o1js';
import { INST_LIMITS } from '../constants.js';
import {
    CHUNK_SIZE,
    ChunkPoints,
    CombinationProgram,
    CombinationProof,
    CombinationRunner,
    DecryptionProgram,
    EncryptedTotal,
    PackedValues,
    QueueProgram,
    Response,
    calculateCoefficients,
    computeResponse,
    proveDecryption,
    runCombinationJob,
} from '../index.js';
import { range } from './helpers/committee.js';
import { encryptTotal, search } from './helpers/request.js';

const q = Scalar.ORDER;
const request = Field(5);

/**
 * Rules of the decryption proofs, without generating proofs
 */
describe('Decryption', () => {
    const T = 2;
    const coefficients = range(T).map(() => Scalar.random().toBigInt());
    const getShare = (member: number) =>
        Scalar.from(
            coefficients.reduce(
                (sum, e, k) => sum + e * BigInt(member + 1) ** BigInt(k),
                0n
            ) % q
        );
    const publicKey = Group.generator.scale(Scalar.from(coefficients[0]));
    let total: EncryptedTotal;
    let respond: (member: number, chunk?: number, id?: Field) => Response;

    beforeAll(async () => {
        for (let program of [
            QueueProgram,
            CombinationProgram,
            DecryptionProgram,
        ])
            await program.compile({ proofsEnabled: false });
        // Two votes, and most entries are empty
        total = encryptTotal(publicKey, CHUNK_SIZE + 1, [
            { 0: 3n, 2: 0n, [CHUNK_SIZE]: 1n },
            { 0: 4n, 143: 900n },
        ]);
        respond = (member, chunk = 0, id = request) =>
            new Response({
                request: id,
                member: Field(member),
                chunk: Field(chunk),
                points: computeResponse(total.R[chunk], getShare(member)),
            });
    });

    const prove = (
        responses: Response[],
        threshold = T,
        run?: CombinationRunner
    ) =>
        proveDecryption(
            { request, threshold },
            total,
            {
                start: Reducer.initialActionState,
                actions: responses.map((e) => Response.toFields(e)),
            },
            search,
            run
        );

    it('Should calculate coefficients for all kinds of groups', () => {
        // The largest coefficients of all groups up to 15 members
        let largest = [0, 3, 4, 5, 7, 8, 9, 11, 14, 17, 19];
        for (let members of [
            [0],
            [19],
            [19, 0, 7],
            range(INST_LIMITS.THRESHOLD),
            range(INST_LIMITS.THRESHOLD).map((e) => e + 5),
            largest,
        ]) {
            let { denominator, coefficients } = calculateCoefficients(members);
            // Interpolate polynomials at zero
            for (let k of range(members.length))
                expect(
                    members.reduce(
                        (sum, e, i) =>
                            sum + coefficients[i] * BigInt(e + 1) ** BigInt(k),
                        0n
                    )
                ).toEqual(k === 0 ? denominator : 0n);
            for (let e of [denominator, ...coefficients])
                expect((e < 0n ? -e : e) < 1n << 48n).toEqual(true);
        }
        let { coefficients } = calculateCoefficients(largest);
        let sizes = coefficients.map(
            (e) => (e < 0n ? -e : e).toString(2).length
        );
        expect(Math.max(...sizes)).toEqual(33);
    });

    it('Should decrypt with any members', async () => {
        for (let members of [
            [0, 1],
            [19, 4],
        ]) {
            let responses = members.flatMap((e) => [respond(e), respond(e, 1)]);
            let { proof, values } = await prove([
                // Not selected
                respond(3, 0, request.sub(1)),
                responses[0],
                ...responses,
                respond(7),
            ]);
            let result = values.toValues();
            expect(result.length).toEqual(1008);
            expect([0, 2, 143, 144].map((e) => result[e])).toEqual([
                7n,
                0n,
                900n,
                1n,
            ]);
            expect(result.reduce((sum, e) => sum + e)).toEqual(908n);
            let output = proof.publicOutput;
            expect(output.chunks).toEqual(Field(2));
            expect(output.threshold).toEqual(Field(T));
            expect(output.encrypted.hash()).toEqual(total.hashesOfM.hash());
        }
    });

    it('Should combine chunks in other processes', async () => {
        let responses = [2, 0].flatMap((e) => [respond(e), respond(e, 1)]);
        let expected = await prove(responses);
        // All jobs are available at once
        let jobs: string[] = [];
        await expect(
            prove(responses, T, async (job) => {
                jobs.push(job);
                throw new Error('Worker failed');
            })
        ).rejects.toThrow('Worker failed');
        expect(jobs.length).toEqual(2);
        // o1js can not generate proofs concurrently in the same process
        let results: string[] = [];
        for (let job of jobs) results.push(await runCombinationJob(job));

        // They can finish in any order
        let { proof, values } = await prove(responses, T, async (job) => {
            let index = jobs.indexOf(job);
            if (index === 0) await new Promise((e) => setTimeout(e, 3000));
            return results[index];
        });
        expect(proof.publicOutput).toEqual(expected.proof.publicOutput);
        expect(values).toEqual(expected.values);

        // Workers can not change the result
        let proveWith = (changed: string[]) => {
            let next = [...changed];
            return prove(responses, T, async () => next.shift()!);
        };
        await proveWith(results);
        await expect(proveWith([results[1], results[0]])).rejects.toThrow(
            'Incorrect chunk'
        );
        let forged = JSON.parse(results[0]);
        // A value of 8 instead of 7, with the denominator of both members
        forged.sums.points[0] = Group.toJSON(
            Group.generator.scale(
                8n * calculateCoefficients([2, 0]).denominator
            )
        );
        await expect(
            proveWith([JSON.stringify(forged), results[1]])
        ).rejects.toThrow();
    });

    it('Should not decrypt without enough members', async () => {
        await expect(
            prove([respond(0), respond(0), respond(0, 1), respond(1, 1)])
        ).rejects.toThrow('Not enough responses');
        // The other share is needed for the correct values
        await expect(prove([respond(0), respond(0, 1)], 1)).rejects.toThrow(
            'No value in'
        );
    });

    it('Should pack values', () => {
        let values = [1n, (1n << 64n) - 1n, 5n, 6n];
        let packed = PackedValues.fromValues(values);
        expect(packed.toValues().slice(0, 5)).toEqual([...values, 0n]);
        let isUsed = (count: number) => range(7).map((e) => Bool(e < count));
        expect(() => packed.hashChunks(isUsed(1))).not.toThrow();
        // Values can not be hidden in unused chunks
        expect(() => packed.hashChunks(isUsed(0))).toThrow();
    });

    describe('Forged combinations', () => {
        const mask = (members: number[]) =>
            Field(members.reduce((sum, e) => sum + 2 ** e, 0));
        const sums = (points: Group[], scalar: bigint, D?: Group[]) =>
            new ChunkPoints({
                points: points.map((e, i) => {
                    if (e.equals(Group.zero).toBoolean()) return e;
                    let point = e.scale(Scalar.from(scalar));
                    return D ? point.sub(D[i]) : point;
                }),
            });
        const start = async (members = [0, 1], chunk = 0, denominator = 1) =>
            (
                await CombinationProgram.start(
                    request,
                    Field(chunk),
                    mask(members),
                    Field(denominator),
                    total.M[chunk]
                )
            ).proof as CombinationProof;
        const add = async (
            proof: CombinationProof,
            points: ChunkPoints,
            response: Response,
            coefficient: number,
            isNegative = false
        ) =>
            (
                await CombinationProgram.add(
                    proof,
                    points,
                    response,
                    Field(coefficient),
                    Bool(isNegative)
                )
            ).proof as CombinationProof;

        it('Should reject incorrect coefficients and responses', async () => {
            // Coefficients of members 0 and 1 are 2 and -1
            let proof = await start();
            let points = total.M[0];
            await add(proof, points, respond(0), 2);
            await add(proof, points, respond(1), 1, true);
            for (let [response, coefficient, isNegative, error] of [
                [respond(0), 1, false, 'Incorrect coefficient'],
                [respond(0), 2, true, 'Incorrect coefficient'],
                [respond(1), 1, false, 'Incorrect coefficient'],
                [respond(2), 2, false, 'Member is not selected'],
                [respond(0, 0, Field(4)), 2, false, 'Incorrect request'],
                [respond(0, 1), 2, false, 'Incorrect chunk'],
            ] as const)
                await expect(
                    add(proof, points, response, coefficient, isNegative)
                ).rejects.toThrow(error);
            await expect(
                add(proof, total.M[1], respond(0), 2)
            ).rejects.toThrow();
            await expect(start([0, 1], 0, 0)).rejects.toThrow();

            let next = await add(proof, points, respond(0), 2);
            let nextPoints = sums(
                points.points,
                1n,
                respond(0).points.map((e) => e.add(e))
            );
            await add(next, nextPoints, respond(1), 1, true);
            await expect(add(next, nextPoints, respond(0), 2)).rejects.toThrow(
                'Member is already added'
            );
        });

        it('Should reject incorrect results', async () => {
            // One member is enough with threshold 1
            let secret = getShare(0);
            let encrypted = encryptTotal(
                Group.generator.scale(secret),
                2 * CHUNK_SIZE,
                [{ 0: 7n, [CHUNK_SIZE]: 8n }]
            );
            let respond = (chunk: number) =>
                new Response({
                    request,
                    member: Field(0),
                    chunk: Field(chunk),
                    points: computeResponse(encrypted.R[chunk], secret),
                });
            let responses = [respond(0), respond(1)];
            let combine = async (chunk: number, id = request) => {
                let { proof } = await CombinationProgram.start(
                    id,
                    Field(chunk),
                    mask([0]),
                    Field(1),
                    encrypted.M[chunk]
                );
                let response = new Response({
                    ...responses[chunk],
                    request: id,
                });
                let points = sums(
                    encrypted.M[chunk].points,
                    1n,
                    response.points
                );
                return {
                    unfinished: proof as CombinationProof,
                    proof: await add(
                        proof as CombinationProof,
                        encrypted.M[chunk],
                        response,
                        1
                    ),
                    points,
                };
            };
            let createQueue = async (selected: Response[]) => {
                let hashes = selected.map((e) => e.hash());
                let size = 400;
                let { proof } = await QueueProgram.first(
                    Reducer.initialActionState,
                    {
                        hashes: range(size).map((i) => hashes[i] ?? Field(0)),
                        isUsed: range(size).map((i) => Bool(i < hashes.length)),
                        chunks: range(size).map(
                            (i) => selected[i]?.chunk ?? Field(7)
                        ),
                    }
                );
                expect(proof.publicOutput.actionState).toEqual(
                    hashes.reduce(
                        (state, e) =>
                            AccountUpdate.Actions.updateSequenceState(state, e),
                        Reducer.initialActionState
                    )
                );
                return proof;
            };
            let toValues = (...values: number[]) => ({
                values: range(CHUNK_SIZE).map((i) => Field(values[i] ?? 0)),
            });

            let queue = await createQueue(responses);
            let chunk = await combine(0);
            let finish = (
                values = toValues(7),
                {
                    from = queue,
                    proof = chunk.proof,
                    points = chunk.points,
                    threshold = 1,
                } = {}
            ) =>
                DecryptionProgram.first(
                    from,
                    proof,
                    points,
                    values,
                    Field(threshold)
                );
            let { proof } = await finish();
            await expect(finish(toValues(8))).rejects.toThrow(
                'Incorrect value'
            );
            await expect(finish(toValues(7, 1))).rejects.toThrow(
                'Incorrect value'
            );
            // Sums that match another value
            let forged = [...chunk.points.points];
            forged[0] = Group.generator.scale(8);
            await expect(
                finish(toValues(8), {
                    points: new ChunkPoints({ points: forged }),
                })
            ).rejects.toThrow();
            await expect(finish(toValues(7), { threshold: 2 })).rejects.toThrow(
                'Incorrect number of members'
            );
            await expect(
                finish(toValues(7), {
                    proof: chunk.unfinished,
                    points: encrypted.M[0],
                })
            ).rejects.toThrow();
            // A response that is not in the queue
            await expect(
                finish(toValues(7), { from: await createQueue([responses[1]]) })
            ).rejects.toThrow('Incorrect responses');
            // Chunks out of order
            let second = await combine(1);
            await expect(
                finish(toValues(8), {
                    proof: second.proof,
                    points: second.points,
                })
            ).rejects.toThrow('Incorrect chunk');

            let next = (
                values: ReturnType<typeof toValues>,
                { proof: combination, points } = second
            ) => DecryptionProgram.next(proof, combination, points, values);
            await next(toValues(8));
            await expect(next(toValues(7))).rejects.toThrow('Incorrect value');
            await expect(next(toValues(7), chunk)).rejects.toThrow(
                'Incorrect chunk'
            );
            await expect(
                next(toValues(8), await combine(1, Field(6)))
            ).rejects.toThrow('Incorrect request');
        });

        it('Should require all selected members', async () => {
            let proof = await start();
            let points = total.M[0];
            let partial = await add(proof, points, respond(0), 2);
            let hash = respond(0).hash();
            let { proof: queue } = await QueueProgram.first(
                Reducer.initialActionState,
                {
                    hashes: range(400).map((i) => (i ? Field(0) : hash)),
                    isUsed: range(400).map((i) => Bool(i === 0)),
                    chunks: range(400).map((i) => Field(i ? 7 : 0)),
                }
            );
            await expect(
                DecryptionProgram.first(
                    queue,
                    partial,
                    points,
                    { values: range(CHUNK_SIZE).map(() => Field(0)) },
                    Field(2)
                )
            ).rejects.toThrow('Missing members');
        });
    });
});
