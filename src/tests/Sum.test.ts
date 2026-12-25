import { AccountUpdate, Field, Group, PrivateKey, Reducer, Scalar } from 'o1js';
import {
    CHUNK_SIZE,
    Collection,
    ENTRIES_PER_BATCH,
    EncryptionBatch,
    Entry,
    EntryLimits,
    GROUP_SIZE,
    GroupSum,
    MAX_CHUNKS,
    MAX_GROUPS,
    QueueSum,
    Submission,
    SumProgram,
    SumProof,
    SumState,
    Tally,
    TotalProgram,
    TotalProof,
    mergeSums,
    proveSum,
    proveTotal,
    range,
    verifyTotal,
} from '../index.js';
import { createEntry } from './helpers/entry.js';

const start = Reducer.initialActionState;

/**
 * Rules of the sum proofs, without generating proofs
 */
describe('Sum', () => {
    const secret = Scalar.random();
    const publicKey = Group.generator.scale(secret);
    const createCollection = (groups: number) =>
        new Collection({
            account: PrivateKey.random().toPublicKey(),
            key: Field(3),
            publicKey,
            groups: Field(groups),
        });
    const submit = (...entries: [group: number, ...values: number[]][]) =>
        createSubmission(
            entries.map(([group, ...values]) =>
                createEntry(publicKey, group, values)
            )
        );
    const createSubmission = (entries: Entry[]): Submission =>
        EncryptionBatch.from(
            entries.map((entry) => ({
                entry,
                limits: new EntryLimits({
                    minimum: Field(0),
                    maximum: Field(0),
                }),
            }))
        ).submission;
    const getActionState = (submissions: Submission[]) =>
        submissions.reduce(
            (state, e) =>
                AccountUpdate.Actions.updateSequenceState(
                    state,
                    AccountUpdate.Actions.hash([Submission.toFields(e)])
                ),
            start
        );
    const expectValues = (R: Group[], M: Group[], values: number[]) =>
        M.forEach((e, i) => {
            let point = R[i].equals(Group.zero).toBoolean()
                ? e
                : e.sub(R[i].scale(secret));
            expect(
                point.equals(Group.generator.scale(values[i] ?? 0)).toBoolean()
            ).toEqual(true);
        });

    beforeAll(async () => {
        for (let program of [SumProgram, TotalProgram])
            await program.compile({ proofsEnabled: false });
    });

    it('Should stay below the limits of rows', async () => {
        let sum = await SumProgram.analyzeMethods();
        expect(sum.first.rows).toBeLessThan(2 ** 15);
        // Verified proofs are not included in the number of rows
        expect(sum.next.rows).toBeLessThan(2 ** 16 - 12000);
        let total = await TotalProgram.analyzeMethods();
        expect(total.arrange.rows).toBeLessThan(2 ** 16 - 100);
    });

    it('Should add up a queue in one or more parts', async () => {
        let submissions = [
            submit([0, 1, 2], [9, 5], [0, 3]),
            submit([MAX_GROUPS - 1, 7]),
            submit(
                ...range(ENTRIES_PER_BATCH).map(
                    (i) => [i % 2, 1] as [number, number]
                )
            ),
        ];
        let queue = new QueueSum(start);
        let proof = await proveSum(queue, submissions);
        expect(proof.publicOutput.actionState).toEqual(
            getActionState(submissions)
        );

        // Two workers
        let first = new QueueSum(start);
        let second = new QueueSum(start);
        second.add(submissions[0]);
        let merged = await mergeSums(
            await proveSum(first, submissions.slice(0, 1)),
            await proveSum(second, submissions.slice(1))
        );
        expect(merged.publicInput).toEqual(proof.publicInput);
        expect(merged.publicOutput).toEqual(proof.publicOutput);

        let collection = createCollection(MAX_GROUPS);
        let { proof: totalProof, total } = await proveTotal(queue, {
            minimum: 1,
            groups: MAX_GROUPS,
        });
        expect(verifyTotal(collection, merged, totalProof)).toEqual({
            start,
            end: getActionState(submissions),
            minimum: Field(1),
            tally: Tally.from(collection.key, total),
        });
        let values: number[] = [];
        values[0] = 1 + 3 + 8;
        values[1] = 2;
        values[GROUP_SIZE] = 7;
        values[9 * GROUP_SIZE] = 5;
        values[(MAX_GROUPS - 1) * GROUP_SIZE] = 7;
        expectValues(
            total.R.flatMap((e) => e.points),
            total.M.flatMap((e) => e.points),
            values
        );
    });

    it('Should support sums that are zero', async () => {
        // Two users can choose randomness that cancels out
        let entry = createEntry(publicKey, 0, [0]);
        let opposite = new Entry({
            ...entry,
            R: entry.R.map((e) => e.neg()),
            M: entry.M.map((e) => e.neg()),
        });
        let queue = new QueueSum(start);
        await proveSum(queue, [
            createSubmission([entry, opposite, entry, entry]),
        ]);
        let { total } = await proveTotal(queue, {
            minimum: 1,
            groups: 1,
        });
        expect(total.R[0].points[0]).toEqual(entry.R[0].add(entry.R[0]));

        queue = new QueueSum(start);
        let proof = await proveSum(queue, [
            createSubmission([entry, opposite]),
        ]);
        let result = await proveTotal(queue, { minimum: 2, groups: 1 });
        for (let e of [
            ...result.total.R[0].points,
            ...result.total.M[0].points,
        ])
            expect(e).toEqual(Group.zero);
        expect(
            verifyTotal(createCollection(1), proof, result.proof).tally
        ).toEqual(Tally.from(3, result.total));
    });

    describe('Forged sums', () => {
        const submission = submit([0, 1], [2, 5]);
        const prove = async (
            changes: Partial<ReturnType<QueueSum['add']>> = {},
            state?: SumState
        ) => {
            let queue = new QueueSum(start);
            let before = queue.state;
            let inputs = { ...queue.add(submission), ...changes };
            let { proof } = await SumProgram.first(
                state ?? before,
                inputs.fields,
                inputs.sums,
                inputs.witnesses
            );
            return proof as SumProof;
        };

        it('Should reject incorrect sums and positions', async () => {
            let queue = new QueueSum(start);
            let { sums, witnesses } = queue.add(submission);
            await prove();
            let other = queue.sums[0];
            await expect(
                prove({ sums: [other, ...sums.slice(1)] })
            ).rejects.toThrow('Incorrect sums');
            await expect(
                prove({
                    sums: [
                        new GroupSum({ ...sums[0], count: Field(5) }),
                        ...sums.slice(1),
                    ],
                })
            ).rejects.toThrow('Incorrect sums');
            await expect(
                prove({ witnesses: [witnesses[1], ...witnesses.slice(1)] })
            ).rejects.toThrow('Incorrect group');
        });

        it('Should not ignore entries or accept an incorrect count', async () => {
            let proof = await prove();
            let { count } = submission;
            for (let value of [0, 1, 3, ENTRIES_PER_BATCH + 1]) {
                let fields = Submission.toFields(submission);
                expect(fields[0]).toEqual(count);
                fields[0] = Field(value);
                let forged = await prove({ fields }).catch(() => undefined);
                if (value === 0 || value > ENTRIES_PER_BATCH)
                    expect(forged).toBeUndefined();
                // Only possible for another action
                if (forged)
                    expect(forged.publicOutput.actionState).not.toEqual(
                        proof.publicOutput.actionState
                    );
            }
        });

        it('Should reject gaps, repeats and another start', async () => {
            let submissions = [submit([0, 1]), submit([1, 2]), submit([0, 3])];
            let part = (from: number, to: number) => {
                let queue = new QueueSum(start);
                submissions.slice(0, from).forEach((e) => queue.add(e));
                return proveSum(queue, submissions.slice(from, to));
            };
            let [a, b, c] = [
                await part(0, 1),
                await part(1, 2),
                await part(2, 3),
            ];
            await mergeSums(await mergeSums(a, b), c);
            for (let [first, second] of [
                [a, c],
                [b, a],
                [a, a],
            ])
                await expect(mergeSums(first, second)).rejects.toThrow(
                    'Incorrect order'
                );
            // Same action states, but other sums
            let queue = new QueueSum(getActionState(submissions.slice(0, 1)));
            let forged = await proveSum(queue, submissions.slice(1, 2));
            await expect(mergeSums(a, forged)).rejects.toThrow(
                'Incorrect sums'
            );
            await expect(SumProgram.merge(b.publicInput, a, b)).rejects.toThrow(
                'Incorrect order'
            );

            queue = new QueueSum(start);
            queue.add(submissions[0]);
            let inputs = queue.add(submissions[1]);
            let next = (state: SumState) =>
                SumProgram.next(
                    state,
                    a,
                    inputs.fields,
                    inputs.sums,
                    inputs.witnesses
                );
            await next(a.publicInput);
            await expect(next(b.publicInput)).rejects.toThrow(
                'Incorrect order'
            );
            await expect(proveSum(new QueueSum(start), [])).rejects.toThrow(
                'Missing submissions'
            );

            // Totals that leave out the first or the last submission
            let { proof: total } = await proveTotal(queue, {
                minimum: 1,
                groups: 2,
            });
            let collection = createCollection(2);
            verifyTotal(collection, await mergeSums(a, b), total);
            expect(() => verifyTotal(collection, b, total)).toThrow(
                'Sums do not start from zero'
            );
            expect(() => verifyTotal(collection, a, total)).toThrow(
                'Incorrect sums'
            );
        });
    });

    describe('Forged totals', () => {
        const submissions = [submit([0, 1], [0, 2], [9, 5], [9, 6], [9, 7])];
        let queue: QueueSum;
        let proof: SumProof;

        beforeAll(async () => {
            queue = new QueueSum(start);
            proof = await proveSum(queue, submissions);
        });

        const arrange = ({ minimum = 1, chunks = 2, sums = queue.sums } = {}) =>
            TotalProgram.arrange(Field(minimum), Field(chunks), sums);

        it('Should require enough entries in each group', async () => {
            await arrange({ minimum: 0 });
            await arrange({ minimum: 2 });
            // Group 9 has 3 entries, but group 0 only has 2
            await expect(arrange({ minimum: 3 })).rejects.toThrow();
            await expect(arrange({ minimum: 2 ** 32 })).rejects.toThrow();
        });

        it('Should reject incorrect sums and hidden chunks', async () => {
            let collection = createCollection(18);
            let verify = async (sums: GroupSum[]) =>
                verifyTotal(
                    collection,
                    proof,
                    (await arrange({ sums })).proof as TotalProof
                );
            await verify(queue.sums);
            let sums = [...queue.sums];
            sums[0] = new GroupSum({ ...sums[0], count: Field(9) });
            await expect(verify(sums)).rejects.toThrow('Incorrect sums');
            sums = [...queue.sums];
            [sums[0], sums[1]] = [sums[1], sums[0]];
            await expect(verify(sums)).rejects.toThrow('Incorrect sums');
            await expect(arrange({ chunks: 1 })).rejects.toThrow(
                'Unused chunk is not empty'
            );
            await expect(arrange({ chunks: 0 })).rejects.toThrow();
            await expect(arrange({ chunks: MAX_CHUNKS + 1 })).rejects.toThrow();
        });

        it('Should require the right number of chunks', async () => {
            let perChunk = CHUNK_SIZE / GROUP_SIZE;
            let total = (await arrange()).proof as TotalProof;
            for (let groups of [perChunk + 1, 2 * perChunk])
                verifyTotal(createCollection(groups), proof, total);
            for (let groups of [1, perChunk, 2 * perChunk + 1, MAX_GROUPS])
                expect(() =>
                    verifyTotal(createCollection(groups), proof, total)
                ).toThrow('Incorrect number of chunks');
        });
    });
});
