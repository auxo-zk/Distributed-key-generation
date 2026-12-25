import { Field, Group, PrivateKey, Scalar } from 'o1js';
import {
    BatchInput,
    Collection,
    ENTRIES_PER_BATCH,
    Encryption,
    EncryptionBatch,
    EncryptionBatchProgram,
    EncryptionBatchProof,
    EncryptionInput,
    EncryptionProgram,
    Entry,
    EntryLimits,
    GROUP_SIZE,
    MAX_ENTRY_SUM,
    MAX_GROUPS,
    proveBatch,
    proveEncryption,
    range,
} from '../index.js';

/**
 * Rules of the encryption proofs, without generating proofs.
 * Range checks are only enforced by proofs, see Encryption.proof.test.ts
 */
describe('Encryption', () => {
    const secret = Scalar.random();
    const account = PrivateKey.random().toPublicKey();
    const create = (values: Partial<Collection> = {}) =>
        new Collection({
            account,
            key: Field(3),
            publicKey: Group.generator.scale(secret),
            groups: Field(2),
            ...values,
        });
    const collection = create();
    const encrypt = (
        values: bigint[],
        { group = 0, context = 1, minimum = 0n, maximum = 100n } = {},
        target = collection
    ) =>
        proveEncryption(target, {
            group,
            values,
            context: Field(context),
            limits: { minimum, maximum },
        });

    beforeAll(async () => {
        for (let program of [EncryptionProgram, EncryptionBatchProgram])
            await program.compile({ proofsEnabled: false });
    });

    it('Should stay below 2^15 rows', async () => {
        for (let program of [EncryptionProgram, EncryptionBatchProgram])
            for (let { rows } of Object.values(await program.analyzeMethods()))
                expect(rows).toBeLessThan(2 ** 15);
    });

    describe('Encryption proof', () => {
        it('Should encrypt values', async () => {
            let values = [5n, 0n, 7n];
            let { entry, proof } = await encrypt(values, { group: 1 });
            range(GROUP_SIZE).forEach((i) => {
                let point = entry.M[i].sub(entry.R[i].scale(secret));
                let value = values[i] ?? 0n;
                expect(
                    point.equals(Group.generator.scale(value)).toBoolean()
                ).toEqual(true);
            });
            expect(proof.publicInput.points).toEqual(entry.hashPoints());
            expect(proof.publicInput.collection).toEqual(collection.hash());
        });

        it('Should check the limits', async () => {
            await encrypt([4n, 6n], { minimum: 10n, maximum: 10n });
            await encrypt([], { maximum: 0n });
            await encrypt([MAX_ENTRY_SUM], { maximum: MAX_ENTRY_SUM });
            for (let [values, minimum, maximum, error] of [
                [[4n, 5n], 10n, 10n, 'Sum is too small'],
                [[4n, 7n], 10n, 10n, 'Sum is too large'],
                [[4n], 5n, 4n, 'Incorrect limits'],
                [[4n], 0n, MAX_ENTRY_SUM + 1n, 'Maximum is too large'],
            ] as const)
                await expect(
                    encrypt([...values], { minimum, maximum })
                ).rejects.toThrow(error);
        });

        it('Should check the group and the collection', async () => {
            await expect(encrypt([1n], { group: 2 })).rejects.toThrow(
                'Incorrect group'
            );
            await expect(
                encrypt([1n], {}, create({ groups: Field(MAX_GROUPS + 1) }))
            ).rejects.toThrow('Incorrect number of groups');
            await encrypt(
                [1n],
                { group: MAX_GROUPS - 1 },
                create({ groups: Field(MAX_GROUPS) })
            );
        });

        it('Should reject points and collections that do not match', async () => {
            let limits = new EntryLimits({
                minimum: Field(0),
                maximum: Field(9),
            });
            let values = range(GROUP_SIZE).map((i) => Field(i ? 0 : 5));
            let randoms = range(GROUP_SIZE).map(() => Scalar.random());
            let { publicKey } = collection;
            let entry = new Entry({
                context: Field(1),
                group: Field(0),
                R: randoms.map((e) => Group.generator.scale(e)),
                M: randoms.map((e, i) =>
                    Group.generator.scale(values[i]).add(publicKey.scale(e))
                ),
            });
            let prove = (
                changed: Partial<Entry> = {},
                hash = collection.hash()
            ) =>
                EncryptionProgram.encrypt(
                    EncryptionInput.from(
                        hash,
                        new Entry({ ...entry, ...changed }),
                        limits
                    ),
                    collection,
                    values,
                    randoms
                );
            await prove();
            for (let name of ['R', 'M'] as const)
                for (let i of [0, GROUP_SIZE - 1]) {
                    let points = [...entry[name]];
                    points[i] = points[i].add(Group.generator);
                    await expect(prove({ [name]: points })).rejects.toThrow(
                        'Incorrect encryption'
                    );
                }
            // Encryptions without randomness, one of them of zero
            for (let i of [0, 1]) {
                let weak = randoms.map((e, j) =>
                    i === j ? Scalar.from(0) : e
                );
                await expect(
                    EncryptionProgram.encrypt(
                        EncryptionInput.from(collection.hash(), entry, limits),
                        collection,
                        values,
                        weak
                    )
                ).rejects.toThrow('Points can not be zero');
            }
            // The helper can not encrypt for this key, but the proof has to reject it
            let zero = create({ publicKey: Group.zero });
            await expect(
                EncryptionProgram.encrypt(
                    EncryptionInput.from(zero.hash(), entry, limits),
                    zero,
                    values,
                    randoms
                )
            ).rejects.toThrow('Incorrect public key');
            for (let other of [
                create({ key: Field(4) }),
                create({ groups: Field(3) }),
                create({ account: PrivateKey.random().toPublicKey() }),
                create({ publicKey: Group.generator }),
            ])
                await expect(prove({}, other.hash())).rejects.toThrow(
                    'Incorrect collection'
                );
        });
    });

    describe('Batch proof', () => {
        let encryptions: Encryption[];

        beforeAll(async () => {
            encryptions = [];
            for (let i of range(ENTRIES_PER_BATCH))
                encryptions.push(
                    await encrypt([BigInt(i)], { group: i % 2, context: i })
                );
        });

        const verify = (
            batch: EncryptionBatch,
            proof: EncryptionBatchProof,
            hash = collection.hash()
        ) => batch.verify(hash, proof);
        const change = (
            batch: EncryptionBatch,
            i: number,
            entry: Partial<Entry>,
            limits: Partial<EntryLimits> = {}
        ) =>
            EncryptionBatch.from(
                batch.submission.entries.map((e, j) => ({
                    entry: j === i ? new Entry({ ...e, ...entry }) : e,
                    limits:
                        j === i
                            ? new EntryLimits({ ...batch.limits[j], ...limits })
                            : batch.limits[j],
                }))
            );

        it('Should accept any number of entries', async () => {
            for (let size of [1, 2, 3, 5, 8, ENTRIES_PER_BATCH]) {
                let { batch, proof } = await proveBatch(
                    encryptions.slice(0, size)
                );
                expect(batch.submission.count).toEqual(Field(size));
                verify(batch, proof);
            }
            await expect(proveBatch([])).rejects.toThrow('Missing entries');
            await expect(
                proveBatch([...encryptions, encryptions[0]])
            ).rejects.toThrow('Too many entries');
        });

        it('Should reject changed entries', async () => {
            let { batch, proof } = await proveBatch(encryptions);
            verify(batch, proof);
            let { entries } = batch.submission;
            for (let i of [0, ENTRIES_PER_BATCH - 1]) {
                for (let [entry, limits] of [
                    [{ context: Field(99) }, {}],
                    [{ group: Field(9) }, {}],
                    [{ R: entries[1].R }, {}],
                    [{ M: entries[1].M }, {}],
                    [{}, { minimum: Field(1) }],
                    [{}, { maximum: Field(1) }],
                ] as const)
                    expect(() =>
                        verify(
                            change(
                                batch,
                                i,
                                entry as Partial<Entry>,
                                limits as Partial<EntryLimits>
                            ),
                            proof
                        )
                    ).toThrow('Incorrect entries');
            }
            expect(() =>
                verify(EncryptionBatch.from(encryptions.slice(1)), proof)
            ).toThrow('Incorrect entries');
            expect(() =>
                verify(EncryptionBatch.from([...encryptions].reverse()), proof)
            ).toThrow('Incorrect entries');
            expect(() =>
                verify(batch, proof, create({ key: Field(4) }).hash())
            ).toThrow('Incorrect collection');
        });

        it('Should reject an incorrect count and hidden entries', async () => {
            let { batch, proof } = await proveBatch(encryptions.slice(0, 2));
            verify(batch, proof);
            let withCount = (count: number) => {
                let changed = change(batch, 0, {});
                changed.submission.count = Field(count);
                return changed;
            };
            expect(() => verify(withCount(0), proof)).toThrow();
            expect(() =>
                verify(withCount(ENTRIES_PER_BATCH + 1), proof)
            ).toThrow();
            expect(() => verify(withCount(1), proof)).toThrow(
                'Unused entry is not empty'
            );
            expect(() => verify(withCount(3), proof)).toThrow(
                'Incorrect entries'
            );
            let hidden = EncryptionBatch.from(encryptions.slice(0, 3));
            hidden.submission.count = Field(2);
            expect(() => verify(hidden, proof)).toThrow(
                'Unused entry is not empty'
            );
        });

        it('Should reject other collections, gaps and partial lists', async () => {
            let hash = collection.hash();
            let other = await encrypt([1n], {}, create({ key: Field(4) }));
            let input = (list: Field, collection = hash) =>
                new BatchInput({ collection, list });
            await expect(proveBatch([encryptions[0], other])).rejects.toThrow(
                'Incorrect collection'
            );

            let one = async (start: BatchInput, encryption: Encryption) =>
                (await EncryptionBatchProgram.one(start, encryption.proof))
                    .proof as EncryptionBatchProof;
            let first = await one(input(Field(0)), encryptions[0]);
            let second = await one(input(first.publicOutput), encryptions[1]);
            let merge = (
                start: BatchInput,
                a: EncryptionBatchProof,
                b: EncryptionBatchProof
            ) => EncryptionBatchProgram.merge(start, a, b);
            await merge(first.publicInput, first, second);
            await expect(
                merge(first.publicInput, second, first)
            ).rejects.toThrow('Incorrect order');
            await expect(
                merge(first.publicInput, first, first)
            ).rejects.toThrow('Incorrect order');
            await expect(
                merge(input(Field(0), Field(1)), first, second)
            ).rejects.toThrow('Incorrect collection');
            let foreign = await one(
                input(first.publicOutput, other.proof.publicInput.collection),
                other
            );
            await expect(
                merge(first.publicInput, first, foreign)
            ).rejects.toThrow('Incorrect collection');
            // A list that does not start from the beginning
            expect(() =>
                verify(EncryptionBatch.from([encryptions[1]]), second)
            ).toThrow('Missing entries');
        });
    });
});
